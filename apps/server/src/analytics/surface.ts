// Volatility surfaces sampled from DXLink Greeks.
//
// For an underlying, the service picks up to 12 expirations (log-spaced in
// time) and, per expiration, the strikes within about ±2.2σ√t of the spot
// (≈ 1Δ–99Δ): OTM puts below the spot, OTM calls above, both sides around
// the money. It subscribes those options' Quote + Greeks through the shared
// hub (reference-counted with every client's subscriptions), within a budget
// of 1,500 options per surface and the DXLink subscription headroom, and
// releases them when the last client stops watching (after a short linger so
// a reconnect does not resubscribe everything). Every few seconds it rebuilds
// the surface (core `buildSurface`) and pushes it to subscribers when it
// changed. The strike plan is refreshed every few minutes as the spot moves.

import type { MarketDataHub } from '@tasty-desk/core'
import type { ChainExpiration, Instrument, MarketMetrics, OptionChain, Quote, VolSurface } from '@tasty-desk/core/types'
import { buildSurface, expirationKind, metricsIvFor, mid, yearsToExpiry, type SurfaceInputExpiry } from '@tasty-desk/core/options'

export interface SurfaceSubscriber {
  pushSurface(s: VolSurface): void
}

export interface SurfaceDeps {
  hub: MarketDataHub
  resolve(symbol: string): Promise<Instrument>
  chain(u: Instrument): Promise<OptionChain>
  metrics(symbol: string): Promise<MarketMetrics | undefined>
  log?: (line: string) => void
}

export interface SurfaceOptions {
  /** options per surface (default 1,500) */
  maxOptions?: number
  maxExpiries?: number
  /** rebuild interval (default 3 s) */
  intervalMs?: number
  /** keep the subscriptions this long after the last subscriber leaves (default 10 s) */
  lingerMs?: number
  /** concurrent surfaces (default 4) */
  maxSurfaces?: number
  /** DXLink subscriptions the whole server may hold (tastytrade's limit is 25,000; default 24,000) */
  dxBudget?: number
  /** re-plan strikes this often (default 5 min) */
  replanMs?: number
  /** σ multiple of the strike range (default 2.2) */
  sigmas?: number
  /** an IV older than this is stale (default 120 s) */
  staleMs?: number
}

interface PlannedExpiry {
  exp: ChainExpiration
  spotSym: string
  strikes: { strike: number; call?: string; put?: string }[]
}

interface Plan {
  expiries: PlannedExpiry[]
  /** every streamer symbol retained (options + underlyings) */
  symbols: string[]
  options: number
  metrics?: MarketMetrics
}

const quoteSpot = (q: Readonly<Quote> | undefined) => (q ? (mid(q.bid, q.ask) ?? (q.last !== undefined && q.last > 0 ? q.last : undefined)) : undefined)

/**
 * Pick at most `max` expirations, log-spaced by DTE, one per date (the root
 * with the most strikes, PM on ties), always keeping the nearest.
 */
export function pickExpirations(exps: ChainExpiration[], max: number, now = Date.now()): ChainExpiration[] {
  const byDate = new Map<string, ChainExpiration>()
  for (const e of exps) {
    if (!e.strikes.length) continue
    if (yearsToExpiry(e.date, e.settlement, now) * 365 * 24 < 1) continue // settles within the hour
    const prev = byDate.get(e.date)
    if (!prev || e.strikes.length > prev.strikes.length || (e.strikes.length === prev.strikes.length && e.settlement === 'PM' && prev.settlement !== 'PM')) byDate.set(e.date, e)
  }
  const list = [...byDate.values()].sort((a, b) => (a.date < b.date ? -1 : 1))
  if (list.length <= max) return list
  const days = list.map((e) => Math.max(0.5, yearsToExpiry(e.date, e.settlement, now) * 365))
  const lo = Math.log(days[0])
  const hi = Math.log(days[days.length - 1])
  const chosen = new Set<number>([0, list.length - 1])
  for (let k = 1; chosen.size < max && k < max * 4; k++) {
    // targets spread evenly in log time; prefer monthlies near a target
    const target = lo + ((hi - lo) * (k % max)) / (max - 1)
    let best = -1
    let bestScore = Infinity
    for (let i = 0; i < list.length; i++) {
      if (chosen.has(i)) continue
      const score = Math.abs(Math.log(days[i]) - target) - (expirationKind(list[i].type) === 'M' ? 0.08 : 0)
      if (score < bestScore) {
        bestScore = score
        best = i
      }
    }
    if (best < 0) break
    chosen.add(best)
  }
  return [...chosen].sort((a, b) => a - b).map((i) => list[i])
}

/** Strikes for one expiration: within ±k·σ√t, evenly thinned to `budget` options, both sides near the money. */
export function pickStrikes(e: ChainExpiration, spot: number, iv: number, t: number, budget: number, sigmas = 2.2): PlannedExpiry['strikes'] {
  const width = Math.min(0.6, Math.max(0.02, sigmas * iv * Math.sqrt(t)))
  const lo = spot * Math.exp(-width)
  const hi = spot * Math.exp(width)
  let inRange = e.strikes.filter((s) => s.strike >= lo && s.strike <= hi)
  if (inRange.length < 5) {
    // thin chains: take the nearest few whatever their distance
    inRange = [...e.strikes].sort((a, b) => Math.abs(a.strike - spot) - Math.abs(b.strike - spot)).slice(0, 9).sort((a, b) => a.strike - b.strike)
  }
  let atm = 0
  for (let i = 1; i < inRange.length; i++) if (Math.abs(inRange[i].strike - spot) < Math.abs(inRange[atm].strike - spot)) atm = i
  // ATM ±1 carry both sides (+3 options); the rest one side each
  const room = Math.max(5, budget - 3)
  let picked = inRange
  if (inRange.length > room) {
    const keep = new Set<number>([atm - 1, atm, atm + 1].filter((i) => i >= 0 && i < inRange.length))
    const stride = inRange.length / (room - keep.size)
    for (let x = 0; keep.size < room && x < inRange.length; x += stride) keep.add(Math.min(inRange.length - 1, Math.round(x)))
    picked = [...keep].sort((a, b) => a - b).map((i) => inRange[i])
    atm = picked.indexOf(inRange[atm])
  }
  return picked.map((s, i) =>
    Math.abs(i - atm) <= 1
      ? { strike: s.strike, call: s.callStreamer, put: s.putStreamer }
      : s.strike < spot
        ? { strike: s.strike, put: s.putStreamer }
        : { strike: s.strike, call: s.callStreamer }
  )
}

const INITIAL_CHECK_MS = 250

class SurfaceJob {
  readonly subs = new Set<SurfaceSubscriber>()
  plan: Plan | null = null
  seq = 0
  state: VolSurface['state'] = 'loading'
  error?: string
  last: VolSurface
  lastKey = ''
  timer: ReturnType<typeof setInterval> | null = null
  initialCheck: ReturnType<typeof setInterval> | null = null
  lingerTimer: ReturnType<typeof setTimeout> | null = null
  planning: Promise<void> | null = null
  plannedAt = 0
  inst: Instrument | null = null
  stopped = false

  constructor(readonly symbol: string) {
    this.last = { symbol, state: 'loading', seq: 0, asOf: Date.now(), subscribed: 0, gridDeltas: [], grid: [], gridFlags: [], expiries: [] }
  }
}

export class SurfaceService {
  private jobs = new Map<string, SurfaceJob>()
  private readonly o: Required<SurfaceOptions>

  constructor(
    private deps: SurfaceDeps,
    o: SurfaceOptions = {}
  ) {
    this.o = {
      maxOptions: o.maxOptions ?? 1500,
      maxExpiries: o.maxExpiries ?? 12,
      intervalMs: o.intervalMs ?? 3000,
      lingerMs: o.lingerMs ?? 10_000,
      maxSurfaces: o.maxSurfaces ?? 4,
      dxBudget: o.dxBudget ?? 24_000,
      replanMs: o.replanMs ?? 300_000,
      sigmas: o.sigmas ?? 2.2,
      staleMs: o.staleMs ?? 120_000
    }
  }

  /** Surfaces being sampled and the options each holds (status / tests). */
  stats() {
    return [...this.jobs.values()].map((j) => ({ symbol: j.symbol, subscribers: j.subs.size, options: j.plan?.options ?? 0, state: j.state }))
  }

  subscribe(sub: SurfaceSubscriber, rawSymbol: string): VolSurface {
    const symbol = rawSymbol.trim().toUpperCase()
    let job = this.jobs.get(symbol)
    if (!job) {
      if (this.jobs.size >= this.o.maxSurfaces) {
        // Drop a surface nobody watches any more (lingering) before refusing.
        const idle = [...this.jobs.values()].find((j) => !j.subs.size)
        if (idle) this.release(idle)
        else throw new Error(`At most ${this.o.maxSurfaces} volatility surfaces at a time`)
      }
      job = new SurfaceJob(symbol)
      this.jobs.set(symbol, job)
      this.startJob(job)
    }
    if (job.lingerTimer) {
      clearTimeout(job.lingerTimer)
      job.lingerTimer = null
    }
    job.subs.add(sub)
    return job.last
  }

  unsubscribe(sub: SurfaceSubscriber, rawSymbol: string) {
    const job = this.jobs.get(rawSymbol.trim().toUpperCase())
    if (!job || !job.subs.delete(sub) || job.subs.size) return
    job.lingerTimer = setTimeout(() => this.release(job), this.o.lingerMs)
  }

  drop(sub: SurfaceSubscriber) {
    for (const job of [...this.jobs.values()]) if (job.subs.has(sub)) this.unsubscribe(sub, job.symbol)
  }

  stop() {
    for (const job of [...this.jobs.values()]) this.release(job)
  }

  private release(job: SurfaceJob) {
    job.stopped = true
    if (job.timer) clearInterval(job.timer)
    if (job.initialCheck) clearInterval(job.initialCheck)
    if (job.lingerTimer) clearTimeout(job.lingerTimer)
    job.timer = job.lingerTimer = null
    if (job.plan) this.deps.hub.releaseHeadless(job.plan.symbols)
    job.plan = null
    if (this.jobs.get(job.symbol) === job) this.jobs.delete(job.symbol)
  }

  private startJob(job: SurfaceJob) {
    job.planning = this.replan(job).finally(() => (job.planning = null))
    job.timer = setInterval(() => this.tick(job), this.o.intervalMs)
  }

  private tick(job: SurfaceJob) {
    if (job.stopped) return
    const due = !job.plan || Date.now() - job.plannedAt > (job.state === 'error' ? 30_000 : this.o.replanMs)
    if (due && !job.planning) job.planning = this.replan(job).finally(() => (job.planning = null))
    this.rebuild(job)
  }

  private async replan(job: SurfaceJob) {
    const hub = this.deps.hub
    try {
      job.inst ??= await this.deps.resolve(job.symbol)
      const inst = job.inst
      const [chain, metrics] = await Promise.all([this.deps.chain(inst), inst.symbol.startsWith('/') ? undefined : this.deps.metrics(inst.symbol).catch(() => undefined)])
      if (job.stopped) return
      const now = Date.now()
      const exps = pickExpirations(chain.expirations, this.o.maxExpiries, now)
      if (!exps.length) throw new Error(`${job.symbol} has no option expirations`)
      // Spots: one per underlying (futures options: each expiration's future).
      const spotSyms = [...new Set(exps.map((e) => e.underlyingStreamer ?? inst.streamerSymbol))]
      const snap = await hub.snapshotQuotes(spotSyms.filter((s) => quoteSpot(hub.peek(s)) === undefined), 3000)
      const spotOf = (s: string) => quoteSpot(hub.peek(s)) ?? quoteSpot(snap.get(s))
      // Budget: per surface, and what DXLink has left (each option = Quote + Greeks).
      const mine = job.plan?.options ?? 0
      const headroom = Math.floor((this.o.dxBudget - hub.subscriptionCount) / 2) + mine
      const total = Math.min(this.o.maxOptions, headroom)
      if (total < exps.length * 5) throw new Error('No market-data subscription budget left for a volatility surface')
      const per = Math.floor(total / exps.length)
      const planned: PlannedExpiry[] = []
      let options = 0
      for (const e of exps) {
        const spotSym = e.underlyingStreamer ?? inst.streamerSymbol
        const spot = spotOf(spotSym)
        if (spot === undefined) continue
        const t = yearsToExpiry(e.date, e.settlement, now)
        const iv = metricsIvFor(metrics, e.date, e.settlement) ?? metrics?.ivIndex ?? 0.3
        const strikes = pickStrikes(e, spot, iv, t, per, this.o.sigmas)
        for (const s of strikes) options += (s.call ? 1 : 0) + (s.put ? 1 : 0)
        planned.push({ exp: e, spotSym, strikes })
      }
      if (!planned.length) throw new Error(`No quote for ${job.symbol}: cannot center the surface`)
      const symbols = [...new Set([...spotSyms, ...planned.flatMap((p) => p.strikes.flatMap((s) => [s.call, s.put].filter((x): x is string => !!x)))])]
      // Retain the new set before releasing the old one: overlapping symbols never drop.
      hub.retainHeadless(symbols)
      if (job.plan) hub.releaseHeadless(job.plan.symbols)
      if (job.stopped) {
        hub.releaseHeadless(symbols)
        return
      }
      job.plan = { expiries: planned, symbols, options, metrics }
      job.plannedAt = Date.now()
      if (job.state === 'error') job.state = 'loading'
      job.error = undefined
      // New subscriptions get snapshots, but contracts shared with an open
      // chain update individually. Publish early only once all are fresh.
      // The first publish (including a normal tick) stops these checks.
      if (!job.seq && this.o.intervalMs > INITIAL_CHECK_MS) {
        job.initialCheck = setInterval(() => {
          if (!hub.isConnected) return
          const ready = symbols.every((s) => {
            const q = hub.peek(s)
            if (spotSyms.includes(s)) return quoteSpot(q) !== undefined
            return (hub.greeksTime(s) ?? 0) >= job.plannedAt &&
              q?.iv !== undefined && q.delta !== undefined && q.bid !== undefined && q.ask !== undefined
          })
          if (ready) this.rebuild(job)
        }, INITIAL_CHECK_MS)
      }
      this.deps.log?.(`surface ${job.symbol}: ${planned.length} expirations, ${options} options`)
    } catch (e) {
      job.plannedAt = Date.now()
      job.error = (e as Error).message
      if (!job.plan) job.state = 'error'
      this.deps.log?.(`surface ${job.symbol}: ${job.error}`)
      this.publish(job, true)
    }
  }

  /** Rebuild from the hub's latest Greeks and push when something changed. */
  rebuild(job: SurfaceJob) {
    const plan = job.plan
    if (!plan) return
    const hub = this.deps.hub
    const now = Date.now()
    const inputs: SurfaceInputExpiry[] = plan.expiries.map(({ exp, spotSym, strikes }) => ({
      date: exp.date,
      dte: exp.dte,
      t: yearsToExpiry(exp.date, exp.settlement, now),
      kind: expirationKind(exp.type),
      settlement: exp.settlement,
      root: exp.root,
      metricsIv: metricsIvFor(plan.metrics, exp.date, exp.settlement),
      spot: quoteSpot(hub.peek(spotSym)),
      strikes: strikes.map((s) => ({ strike: s.strike, call: s.call ? sample(hub, s.call) : undefined, put: s.put ? sample(hub, s.put) : undefined }))
    }))
    const core = buildSurface(inputs, { now, staleMs: this.o.staleMs })
    const anyIv = core.expiries.some((e) => e.quality.live + e.quality.stale > 0)
    job.state = !anyIv ? 'loading' : !hub.isConnected || !core.dataAt || now - core.dataAt > this.o.staleMs ? 'stale' : 'live'
    const m = plan.metrics
    job.last = {
      symbol: job.symbol,
      state: job.state,
      error: job.error,
      seq: job.seq,
      subscribed: plan.options,
      ...core,
      metrics: m ? { ivIndex: m.ivIndex, ivRank: m.ivRank, ivPercentile: m.ivPercentile, hv30: m.hv30 } : undefined
    }
    this.publish(job)
  }

  private publish(job: SurfaceJob, force = false) {
    if (job.initialCheck) {
      clearInterval(job.initialCheck)
      job.initialCheck = null
    }
    const s = job.last
    // Only the content counts as a change (not asOf).
    const key = `${job.state}|${job.error ?? ''}|${JSON.stringify(s.grid)}|${s.expiries.map((e) => `${e.ivs.join(',')}:${e.bidIvs?.join(',') ?? ''}:${e.askIvs?.join(',') ?? ''}:${e.straddle ?? ''}`).join(';')}|${s.spot ?? ''}`
    if (!force && key === job.lastKey) return
    job.lastKey = key
    job.seq++
    job.last = { ...s, state: job.state, error: job.error, seq: job.seq, asOf: Date.now() }
    for (const sub of job.subs) sub.pushSurface(job.last)
  }
}

function sample(hub: MarketDataHub, sym: string) {
  const q = hub.peek(sym)
  if (!q) return undefined
  return { iv: q.iv, delta: q.delta, bid: q.bid, ask: q.ask, ts: hub.greeksTime(sym) }
}

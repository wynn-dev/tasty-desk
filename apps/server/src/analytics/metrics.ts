// tastytrade market metrics, cached and batched for every client.
//
// One REST call serves many symbols (`/market-metrics?symbols=A,B,…`), so
// concurrent requests are coalesced for a few milliseconds and sent together
// (≤ 100 symbols per call). Results are cached for `ttlMs` (60 s): IV rank,
// HV and per-expiration IV move slowly, and this keeps the server well
// inside tastytrade's rate limits whatever the clients do. Subscribers get a
// `metrics` event when a refresh changes a symbol's numbers.

import type { MarketMetrics } from '@tasty-desk/core/types'

export interface MetricsSubscriber {
  pushMetrics(m: MarketMetrics): void
}

export interface MetricsOptions {
  ttlMs?: number
  /** how often subscribed symbols are refreshed */
  refreshMs?: number
  /** coalescing window for concurrent requests */
  batchMs?: number
  maxBatch?: number
  log?: (line: string) => void
}

/** Equity/ETF/index tickers and futures products (`/ES`). */
export const METRICS_SYMBOL_RE = /^\/?[A-Z][A-Z0-9./]{0,9}$/

interface Waiter {
  resolve(m: MarketMetrics | undefined): void
  reject(e: Error): void
}

/** The numbers that matter for "did it change" (not the fetch time). */
const fingerprint = (m: MarketMetrics) => JSON.stringify({ ...m, fetchedAt: 0 })

export class MetricsService {
  private cache = new Map<string, MarketMetrics>()
  /** symbols tastytrade returned nothing for (until the TTL passes) */
  private empty = new Map<string, number>()
  private inflight = new Map<string, Promise<MarketMetrics | undefined>>()
  private queue = new Map<string, Waiter[]>()
  private flushTimer: ReturnType<typeof setTimeout> | null = null
  private subs = new Map<MetricsSubscriber, Set<string>>()
  private refreshTimer: ReturnType<typeof setInterval> | null = null
  private readonly ttlMs: number
  private readonly batchMs: number
  private readonly maxBatch: number
  /** REST calls made (tests) */
  calls = 0

  constructor(
    private fetch: (symbols: string[]) => Promise<MarketMetrics[]>,
    private o: MetricsOptions = {}
  ) {
    this.ttlMs = o.ttlMs ?? 60_000
    this.batchMs = o.batchMs ?? 15
    this.maxBatch = o.maxBatch ?? 100
  }

  start() {
    if (this.refreshTimer) return
    this.refreshTimer = setInterval(() => void this.refreshSubscribed(), this.o.refreshMs ?? this.ttlMs)
  }

  stop() {
    if (this.refreshTimer) clearInterval(this.refreshTimer)
    this.refreshTimer = null
    if (this.flushTimer) clearTimeout(this.flushTimer)
    this.flushTimer = null
    for (const [, ws] of this.queue) for (const w of ws) w.reject(new Error('Server stopping'))
    this.queue.clear()
  }

  peek(symbol: string): MarketMetrics | undefined {
    return this.cache.get(symbol)
  }

  /** Metrics for these symbols: cached when fresh, else fetched (batched). Unknown symbols are left out. */
  async get(symbols: string[], maxAgeMs = this.ttlMs): Promise<MarketMetrics[]> {
    const uniq = [...new Set(symbols.map((s) => s.trim().toUpperCase()).filter((s) => METRICS_SYMBOL_RE.test(s)))]
    const now = Date.now()
    const out = await Promise.allSettled(
      uniq.map((s) => {
        const c = this.cache.get(s)
        if (c && now - c.fetchedAt < maxAgeMs) return Promise.resolve(c)
        const e = this.empty.get(s)
        if (e && now - e < maxAgeMs) return Promise.resolve(undefined)
        return this.load(s)
      })
    )
    const list: MarketMetrics[] = []
    let err: Error | undefined
    out.forEach((r, i) => {
      if (r.status === 'fulfilled') {
        if (r.value) list.push(r.value)
        return
      }
      err = r.reason as Error
      // A failed refresh still answers with what we had.
      const stale = this.cache.get(uniq[i])
      if (stale) list.push(stale)
    })
    if (!list.length && err) throw err
    return list
  }

  async getOne(symbol: string): Promise<MarketMetrics | undefined> {
    return (await this.get([symbol]))[0]
  }

  private load(symbol: string): Promise<MarketMetrics | undefined> {
    const running = this.inflight.get(symbol)
    if (running) return running
    const p = new Promise<MarketMetrics | undefined>((resolve, reject) => {
      const ws = this.queue.get(symbol) ?? []
      ws.push({ resolve, reject })
      this.queue.set(symbol, ws)
      if (this.queue.size >= this.maxBatch) this.flush()
      else if (!this.flushTimer) this.flushTimer = setTimeout(() => this.flush(), this.batchMs)
    }).finally(() => this.inflight.delete(symbol))
    this.inflight.set(symbol, p)
    return p
  }

  private flush() {
    if (this.flushTimer) clearTimeout(this.flushTimer)
    this.flushTimer = null
    const batch = [...this.queue].slice(0, this.maxBatch)
    for (const [s] of batch) this.queue.delete(s)
    if (this.queue.size) this.flushTimer = setTimeout(() => this.flush(), 0)
    if (!batch.length) return
    this.calls++
    // async: a fetch that throws at once (brokerage not ready) must also settle the waiters
    ;(async () => await this.fetch(batch.map(([s]) => s)))().then(
      (list) => {
        const by = new Map(list.map((m) => [m.symbol.toUpperCase(), m]))
        for (const [s, ws] of batch) {
          const m = by.get(s)
          if (m) {
            const prev = this.cache.get(s)
            this.cache.set(s, m)
            this.empty.delete(s)
            if (!prev || fingerprint(prev) !== fingerprint(m)) this.publish(m)
          } else this.empty.set(s, Date.now())
          for (const w of ws) w.resolve(m)
        }
      },
      (e: Error) => {
        this.o.log?.(`market-metrics for ${batch.length} symbols failed: ${e.message}`)
        for (const [, ws] of batch) for (const w of ws) w.reject(e)
      }
    )
  }

  private publish(m: MarketMetrics) {
    for (const [sub, syms] of this.subs) if (syms.has(m.symbol)) sub.pushMetrics(m)
  }

  /** Subscribe and return the current values (events follow when they change). */
  async subscribe(sub: MetricsSubscriber, symbols: string[], maxPerSubscriber = 500): Promise<MarketMetrics[]> {
    const set = this.subs.get(sub) ?? new Set<string>()
    const add = symbols.map((s) => s.trim().toUpperCase()).filter((s) => METRICS_SYMBOL_RE.test(s))
    if (set.size + add.length > maxPerSubscriber) throw new Error(`At most ${maxPerSubscriber} metrics subscriptions per connection`)
    for (const s of add) set.add(s)
    this.subs.set(sub, set)
    this.start()
    return this.get(add)
  }

  unsubscribe(sub: MetricsSubscriber, symbols: string[]) {
    const set = this.subs.get(sub)
    if (!set) return
    for (const s of symbols) set.delete(s.trim().toUpperCase())
    if (!set.size) this.subs.delete(sub)
  }

  drop(sub: MetricsSubscriber) {
    this.subs.delete(sub)
  }

  /** Re-fetch every subscribed symbol (older than the TTL); changes are pushed by `flush`. */
  async refreshSubscribed() {
    const all = new Set<string>()
    for (const syms of this.subs.values()) for (const s of syms) all.add(s)
    if (!all.size) return
    try {
      await this.get([...all], this.ttlMs - 1000)
    } catch {
      /* logged in flush; the next round retries */
    }
  }
}

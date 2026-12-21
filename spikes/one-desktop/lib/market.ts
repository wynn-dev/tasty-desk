/**
 * Deterministic synthetic market, modelled on the Electron simulator
 * (src/main/mock/server.ts + market.ts) so both benches see the same load:
 *
 * - A 100 ms tick. Each subscribed symbol updates with probability rate × 0.1
 *   (rate 10 → every tick, the Electron bench default).
 * - An update is a Quote event; 40 % also carry a Trade (and a T&S print when the
 *   symbol has a T&S subscriber); options carry Greeks 50 % of the time.
 * - Candles update whenever their underlying moved.
 *
 * Subscriptions are ref-counted by the panels from their visible rows, like a
 * virtualized client of the server. Everything runs on One's JS thread, so this
 * generator's cost is part of the One app's measured CPU (in Electron the simulator
 * and DXLink parsing run in the main process and are counted there too).
 */

// ---------------------------------------------------------------- PRNG

let seed = 0x9e3779b9
/** mulberry32: deterministic across runs */
export function rand(): number {
  seed |= 0
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}
function gauss(): number {
  let u = 0
  while (u === 0) u = rand()
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rand())
}

// ---------------------------------------------------------------- types

export interface Quote {
  bid: number
  ask: number
  bidSize: number
  askSize: number
  last: number
  prevClose: number
  volume: number
  /** options only */
  delta?: number
  iv?: number
  oi?: number
  theo?: number
}

export interface Bar {
  time: number
  open: number
  high: number
  low: number
  close: number
  volume: number
}

export interface Print {
  id: number
  time: number
  price: number
  size: number
  side: 1 | -1 | 0
}

export interface Underlying {
  sym: string
  name: string
  price: number
  prevClose: number
  open: number
  high: number
  low: number
  volume: number
  vol: number
}

export interface OptionContract {
  sym: string
  root: string
  strike: number
  call: boolean
  /** years to expiry */
  t: number
}

// ---------------------------------------------------------------- universe

const BASE = ['SPY', 'QQQ', 'IWM', 'AAPL', 'MSFT', 'NVDA', 'TSLA', 'AMZN', 'META', 'GOOGL']
const EXTRA = ['AMD', 'NFLX', 'JPM', 'XOM', 'BA', 'DIS', 'KO', 'PEP', 'WMT', 'COST', 'INTC', 'CSCO', 'ORCL', 'CRM', 'ADBE', 'PYPL', 'UBER', 'SHOP', 'SQ', 'PLTR']
const NAMES: Record<string, string> = {
  SPY: 'SPDR S&P 500 ETF',
  QQQ: 'Invesco QQQ Trust',
  IWM: 'iShares Russell 2000 ETF',
  AAPL: 'Apple Inc.',
  MSFT: 'Microsoft Corp.',
  NVDA: 'NVIDIA Corp.',
  TSLA: 'Tesla Inc.',
  AMZN: 'Amazon.com Inc.',
  META: 'Meta Platforms',
  GOOGL: 'Alphabet Inc.'
}
const SEED_PRICE: Record<string, number> = { SPY: 684.9, QQQ: 619.7, IWM: 251.9, AAPL: 278, MSFT: 505, NVDA: 182, TSLA: 455, AMZN: 229.9, META: 659.8, GOOGL: 309.9 }

/** Same symbol list as src/main/bench.ts */
export function benchSymbols(n = 150): string[] {
  const base = [...BASE, ...EXTRA]
  const out: string[] = []
  for (let i = 0; out.length < n; i++) out.push(i < base.length ? base[i]! : `Z${String(i).padStart(3, '0')}`)
  return out
}

export const underlyings = new Map<string, Underlying>()
for (const sym of benchSymbols(150)) {
  const p = SEED_PRICE[sym] ?? 20 + rand() * 480
  const prev = p * (1 + (rand() - 0.5) * 0.03)
  underlyings.set(sym, { sym, name: NAMES[sym] ?? `${sym} Holdings`, price: p, prevClose: prev, open: prev, high: Math.max(p, prev), low: Math.min(p, prev), volume: Math.floor(rand() * 5e6), vol: 0.18 + rand() * 0.35 })
}

// ---------------------------------------------------------------- options (Black-Scholes)

function ncdf(x: number): number {
  const a1 = 0.254829592, a2 = -0.284496736, a3 = 1.421413741, a4 = -1.453152027, a5 = 1.061405429, p = 0.3275911
  const s = x < 0 ? -1 : 1
  const z = Math.abs(x) / Math.SQRT2
  const t = 1 / (1 + p * z)
  const y = 1 - ((((a5 * t + a4) * t + a3) * t + a2) * t + a1) * t * Math.exp(-z * z)
  return 0.5 * (1 + s * y)
}
function bs(spot: number, k: number, t: number, iv: number, call: boolean) {
  const sq = iv * Math.sqrt(t)
  const d1 = (Math.log(spot / k) + 0.5 * iv * iv * t) / sq
  const d2 = d1 - sq
  const price = call ? spot * ncdf(d1) - k * ncdf(d2) : k * ncdf(-d2) - spot * ncdf(-d1)
  return { price: Math.max(0.01, price), delta: call ? ncdf(d1) : ncdf(d1) - 1 }
}

export let CHAIN_HALF = 30
export function setChainHalf(n: number) {
  CHAIN_HALF = n
}
export const options = new Map<string, OptionContract>()
export interface ChainRow {
  strike: number
  call: string
  put: string
}
const chains = new Map<string, { atm: number; step: number; rows: ChainRow[] }>()

/** Same strike grid as the Electron simulator (src/main/mock/market.ts strikeStep). */
export function strikeStep(price: number) {
  if (price < 25) return 0.5
  if (price < 100) return 1
  if (price < 300) return 2.5
  if (price < 1000) return 5
  return price < 5000 ? 10 : 25
}

/**
 * Strikes around the money. The Electron simulator lists 61 strikes per expiry
 * (src/main/mock/transport.ts), so its "±40" bench chain shows all 61: half = 30 matches it.
 */
export function chainFor(root: string, half = CHAIN_HALF) {
  const key = `${root}:${half}`
  let c = chains.get(key)
  if (c) return c
  const u = underlyings.get(root)!
  const step = strikeStep(u.price)
  const atm = Math.round(u.price / step) * step
  const rows: ChainRow[] = []
  for (let i = -half; i <= half; i++) {
    const strike = atm + i * step
    const call = `.${root}261231C${strike}`
    const put = `.${root}261231P${strike}`
    options.set(call, { sym: call, root, strike, call: true, t: 10 / 365 })
    options.set(put, { sym: put, root, strike, call: false, t: 10 / 365 })
    rows.push({ strike, call, put })
  }
  c = { atm, step, rows }
  chains.set(key, c)
  return c
}

// ---------------------------------------------------------------- quote state

export const quotes = new Map<string, Quote>()
const oiSeed = new Map<string, number>()

function equityQuote(u: Underlying): Quote {
  const spread = Math.max(0.01, Math.round(u.price * 0.0001 * 100) / 100)
  const bid = Math.round((u.price - spread / 2) * 100) / 100
  return { bid, ask: Math.round((bid + spread) * 100) / 100, bidSize: 1 + Math.floor(rand() * 20), askSize: 1 + Math.floor(rand() * 20), last: u.price, prevClose: u.prevClose, volume: u.volume }
}

function optionQuote(o: OptionContract): Quote {
  const u = underlyings.get(o.root)!
  const m = Math.log(o.strike / u.price)
  const iv = u.vol * (1 + 2.2 * m * m) + (o.call ? 0 : 0.01)
  const { price, delta } = bs(u.price, o.strike, o.t, iv, o.call)
  const spread = Math.max(0.01, Math.round(price * 0.02 * 100) / 100)
  const bid = Math.max(0, Math.round((price - spread / 2) * 100) / 100)
  let oi = oiSeed.get(o.sym)
  if (oi === undefined) oiSeed.set(o.sym, (oi = Math.floor(200 + rand() * 20000 * Math.exp(-40 * m * m))))
  return { bid, ask: Math.round((bid + spread) * 100) / 100, bidSize: 10 + Math.floor(rand() * 90), askSize: 10 + Math.floor(rand() * 90), last: price, prevClose: price, volume: Math.floor(rand() * 5000), delta, iv, oi, theo: price }
}

function computeQuote(sym: string): Quote | undefined {
  const o = options.get(sym)
  if (o) return optionQuote(o)
  const u = underlyings.get(sym)
  return u ? equityQuote(u) : undefined
}

// ---------------------------------------------------------------- candles & prints

const candleSubs = new Map<string, { root: string; period: number; bars: Bar[]; listeners: Set<(b: Bar, all: Bar[]) => void> }>()

/** Deterministic history ending now, then streamed updates. */
export function candles(root: string, periodSec: number, onBar: (b: Bar, all: Bar[]) => void): { history: Bar[]; release: () => void } {
  const key = `${root}@${periodSec}`
  let c = candleSubs.get(key)
  if (!c) {
    const u = underlyings.get(root)!
    const n = 600
    const now = Math.floor(Date.now() / 1000)
    const t0 = now - (now % periodSec) - (n - 1) * periodSec
    // walk backwards from the current price so the last bar meets the live quote
    const closes: number[] = new Array(n)
    let p = u.price
    const sd = u.vol * Math.sqrt(periodSec / (252 * 6.5 * 3600))
    for (let i = n - 1; i >= 0; i--) {
      closes[i] = p
      p = p / (1 + gauss() * sd)
    }
    const bars: Bar[] = []
    let prev = p
    for (let i = 0; i < n; i++) {
      const close = closes[i]!
      const open = prev
      const wig = Math.abs(gauss()) * sd * close * 0.6
      bars.push({ time: t0 + i * periodSec, open, high: Math.max(open, close) + wig, low: Math.min(open, close) - wig, close, volume: Math.floor(2e4 + rand() * 2e5) })
      prev = close
    }
    c = { root, period: periodSec, bars, listeners: new Set() }
    candleSubs.set(key, c)
  }
  c.listeners.add(onBar)
  const cc = c
  return { history: c.bars, release: () => cc.listeners.delete(onBar) }
}

const tsSubs = new Map<string, { prints: Print[]; listeners: Set<() => void> }>()
let printId = 0
export function timeAndSales(sym: string, listener: () => void): { prints: Print[]; release: () => void } {
  let t = tsSubs.get(sym)
  if (!t) tsSubs.set(sym, (t = { prints: [], listeners: new Set() }))
  t.listeners.add(listener)
  const tt = t
  return { prints: t.prints, release: () => tt.listeners.delete(listener) }
}

// ---------------------------------------------------------------- subscriptions & store

const refs = new Map<string, number>()
const listeners = new Map<string, Set<() => void>>()

export function retain(syms: readonly string[]) {
  for (const s of syms) {
    const c = refs.get(s) ?? 0
    refs.set(s, c + 1)
    if (c === 0 && !quotes.has(s)) {
      const q = computeQuote(s)
      if (q) quotes.set(s, q)
    }
  }
}
export function release(syms: readonly string[]) {
  for (const s of syms) {
    const c = refs.get(s) ?? 0
    if (c <= 1) refs.delete(s)
    else refs.set(s, c - 1)
  }
}
export function subscribeSymbol(sym: string, cb: () => void): () => void {
  let set = listeners.get(sym)
  if (!set) listeners.set(sym, (set = new Set()))
  set.add(cb)
  return () => {
    set!.delete(cb)
    if (!set!.size) listeners.delete(sym)
  }
}
export function getQuote(sym: string): Quote | undefined {
  let q = quotes.get(sym)
  if (!q) {
    q = computeQuote(sym)
    if (q) quotes.set(sym, q)
  }
  return q
}

// Same coalescing as the Electron renderer store (NOTIFY_INTERVAL_MS = 50).
const NOTIFY_MS = 50
const dirty = new Set<string>()
const dirtyPrints = new Set<string>()
let notifyTimer: ReturnType<typeof setTimeout> | null = null
const flushHooks = new Set<() => void>()
export function onFlush(cb: () => void): () => void {
  flushHooks.add(cb)
  return () => flushHooks.delete(cb)
}
/**
 * 'coalesce' (default): like Electron, notify everything dirty at most every 50 ms.
 * 'paced': notify from requestAnimationFrame, at most PACED_PER_FRAME symbols a frame,
 * so a 100 ms tick that dirties ~400 rows is spread over several frames instead of one.
 */
let flushMode: 'coalesce' | 'paced' = 'coalesce'
let PACED_PER_FRAME = 80
export function setFlushMode(mode: 'coalesce' | 'paced', perFrame = 80) {
  flushMode = mode
  PACED_PER_FRAME = perFrame
}
let paced = false
function pacedFlush() {
  const t0 = performance.now()
  let n = 0
  for (const s of dirty) {
    dirty.delete(s)
    const set = listeners.get(s)
    if (set) for (const l of set) l()
    if (++n >= PACED_PER_FRAME) break
  }
  for (const s of dirtyPrints) {
    const t = tsSubs.get(s)
    if (t) for (const l of t.listeners) l()
  }
  dirtyPrints.clear()
  for (const h of flushHooks) h()
  stats.notifyMs += performance.now() - t0
  if (dirty.size) requestAnimationFrame(pacedFlush)
  else paced = false
}
function scheduleNotify() {
  if (flushMode === 'paced') {
    if (!paced) {
      paced = true
      requestAnimationFrame(pacedFlush)
    }
    return
  }
  if (notifyTimer !== null) return
  notifyTimer = setTimeout(flush, NOTIFY_MS)
}
function flush() {
  notifyTimer = null
  const t0 = performance.now()
  for (const s of dirty) {
    const set = listeners.get(s)
    if (set) for (const l of set) l()
  }
  dirty.clear()
  for (const s of dirtyPrints) {
    const t = tsSubs.get(s)
    if (t) for (const l of t.listeners) l()
  }
  dirtyPrints.clear()
  for (const h of flushHooks) h()
  stats.notifyMs += performance.now() - t0
}

// ---------------------------------------------------------------- the tick

export const stats = {
  rate: 10,
  events: 0,
  patches: 0,
  /** JS time spent generating + applying events, ms */
  genMs: 0,
  /** JS time spent notifying subscribers (React work scheduled from here), ms */
  notifyMs: 0,
  get subscriptions() {
    // count like DXLink: Quote+Trade+Summary per symbol, +Greeks for options, plus candles and T&S
    let n = 0
    for (const s of refs.keys()) n += options.has(s) ? 4 : 3
    for (const c of candleSubs.values()) if (c.listeners.size) n++
    for (const t of tsSubs.values()) if (t.listeners.size) n++
    return n
  },
  get symbols() {
    return refs.size
  }
}

const TICK_MS = 100
function step(dt: number) {
  for (const u of underlyings.values()) {
    const sd = u.vol * Math.sqrt(dt / (252 * 6.5 * 3600)) * 6
    u.price = Math.max(1, u.price * (1 + gauss() * sd))
    u.high = Math.max(u.high, u.price)
    u.low = Math.min(u.low, u.price)
  }
}

function tick() {
  const t0 = performance.now()
  const dt = TICK_MS / 1000
  step(dt)
  const p = Math.min(1, stats.rate * dt)
  const moved = new Set<string>()
  const now = Date.now()
  for (const sym of refs.keys()) {
    if (rand() > p) continue
    const q = computeQuote(sym)
    if (!q) continue
    const prev = quotes.get(sym)
    stats.events++
    const opt = options.get(sym)
    if (rand() < 0.4) {
      stats.events++ // Trade
      const u = opt ? undefined : underlyings.get(sym)
      if (u) {
        const size = 1 + Math.floor(rand() * 300)
        u.volume += size
        q.volume = u.volume
        const t = tsSubs.get(sym)
        if (t && t.listeners.size) {
          stats.events++ // TimeAndSale
          // at/through the quote: aggressor side; inside the spread: tick rule
          const prevPx = t.prints[0]?.price ?? u.price
          const side = u.price >= q.ask ? 1 : u.price <= q.bid ? -1 : u.price > prevPx ? 1 : u.price < prevPx ? -1 : 0
          t.prints.unshift({ id: ++printId, time: now, price: u.price, size, side })
          if (t.prints.length > 300) t.prints.length = 300
          dirtyPrints.add(sym)
        }
      }
    } else if (prev) q.volume = prev.volume
    if (opt) {
      if (rand() < 0.5) stats.events++ // Greeks
      else if (prev) {
        q.delta = prev.delta
        q.iv = prev.iv
      }
    } else moved.add(sym)
    quotes.set(sym, q)
    if (listeners.has(sym)) {
      dirty.add(sym)
      stats.patches++
    }
  }
  for (const c of candleSubs.values()) {
    if (!c.listeners.size) continue
    if (!moved.has(c.root) && rand() > p) continue
    const u = underlyings.get(c.root)!
    stats.events++
    const sec = Math.floor(now / 1000)
    const t = sec - (sec % c.period)
    let last = c.bars[c.bars.length - 1]!
    if (t > last.time) {
      last = { time: t, open: last.close, high: last.close, low: last.close, close: last.close, volume: 0 }
      c.bars.push(last)
      if (c.bars.length > 5000) c.bars.splice(0, c.bars.length - 5000)
    }
    last.close = u.price
    last.high = Math.max(last.high, u.price)
    last.low = Math.min(last.low, u.price)
    last.volume += 50 + Math.floor(rand() * 500)
    for (const l of c.listeners) l(last, c.bars)
  }
  if (dirty.size || dirtyPrints.size) scheduleNotify()
  stats.genMs += performance.now() - t0
}

let started = false
export function startMarket(rate = 10) {
  stats.rate = rate
  if (started) return
  started = true
  setInterval(tick, TICK_MS)
}

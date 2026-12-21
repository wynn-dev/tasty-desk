// Synthetic market used by the simulator environment (tests, demos, benchmarks).
// Prices follow a random walk; options are priced with Black-Scholes off
// their underlying so a chain moves coherently.

export interface Underlying {
  symbol: string
  streamer: string
  kind: 'equity' | 'future'
  price: number
  prevClose: number
  open: number
  high: number
  low: number
  volume: number
  vol: number
  tick: number
  multiplier: number
  description: string
}

export interface FutureProduct {
  code: string
  exchange: string
  price: number
  tick: number
  multiplier: number
  description: string
}

export const FUTURE_PRODUCTS: FutureProduct[] = [
  { code: 'ES', exchange: 'XCME', price: 6850, tick: 0.25, multiplier: 50, description: 'E-mini S&P 500' },
  { code: 'NQ', exchange: 'XCME', price: 25400, tick: 0.25, multiplier: 20, description: 'E-mini Nasdaq-100' },
  { code: 'RTY', exchange: 'XCME', price: 2550, tick: 0.1, multiplier: 50, description: 'E-mini Russell 2000' },
  { code: 'CL', exchange: 'XNYM', price: 68.5, tick: 0.01, multiplier: 1000, description: 'Crude Oil' },
  { code: 'GC', exchange: 'XCEC', price: 4150, tick: 0.1, multiplier: 100, description: 'Gold' },
  { code: 'ZB', exchange: 'XCBT', price: 117.5, tick: 0.03125, multiplier: 1000, description: '30-Year T-Bond' },
  { code: 'MES', exchange: 'XCME', price: 6850, tick: 0.25, multiplier: 5, description: 'Micro E-mini S&P 500' }
]

const KNOWN: Record<string, [number, string]> = {
  SPY: [685, 'SPDR S&P 500 ETF'],
  QQQ: [620, 'Invesco QQQ Trust'],
  IWM: [252, 'iShares Russell 2000 ETF'],
  AAPL: [278, 'Apple Inc.'],
  MSFT: [505, 'Microsoft Corp.'],
  NVDA: [182, 'NVIDIA Corp.'],
  TSLA: [455, 'Tesla Inc.'],
  AMZN: [230, 'Amazon.com Inc.'],
  META: [660, 'Meta Platforms Inc.'],
  GOOGL: [310, 'Alphabet Inc.'],
  AMD: [215, 'Advanced Micro Devices'],
  NFLX: [96, 'Netflix Inc.'],
  JPM: [315, 'JPMorgan Chase'],
  XOM: [118, 'Exxon Mobil'],
  SPX: [6850, 'S&P 500 Index']
}

const MONTHS = 'FGHJKMNQUVXZ'

function hash(s: string) {
  let h = 2166136261
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619)
  return (h >>> 0) / 4294967296
}

/** Seeded PRNG so candle history is stable across reconnects. */
function rng(seed: number) {
  let a = Math.floor(seed * 2 ** 32) >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function gauss(r: () => number) {
  const u = Math.max(1e-12, r())
  const v = r()
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v)
}

function erf(x: number) {
  const s = Math.sign(x)
  x = Math.abs(x)
  const t = 1 / (1 + 0.3275911 * x)
  const y = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x)
  return s * y
}
const cdf = (x: number) => 0.5 * (1 + erf(x / Math.SQRT2))
const pdf = (x: number) => Math.exp(-0.5 * x * x) / Math.sqrt(2 * Math.PI)

export function blackScholes(S: number, K: number, T: number, sigma: number, call: boolean, r = 0.04) {
  T = Math.max(T, 1 / 365 / 24)
  const sq = Math.sqrt(T)
  const d1 = (Math.log(S / K) + (r + 0.5 * sigma * sigma) * T) / (sigma * sq)
  const d2 = d1 - sigma * sq
  const disc = Math.exp(-r * T)
  const price = call ? S * cdf(d1) - K * disc * cdf(d2) : K * disc * cdf(-d2) - S * cdf(-d1)
  const delta = call ? cdf(d1) : cdf(d1) - 1
  const gamma = pdf(d1) / (S * sigma * sq)
  const vega = (S * pdf(d1) * sq) / 100
  const theta = (-(S * pdf(d1) * sigma) / (2 * sq) - (call ? 1 : -1) * r * K * disc * cdf(call ? d2 : -d2)) / 365
  const rho = ((call ? 1 : -1) * K * T * disc * cdf(call ? d2 : -d2)) / 100
  return { price: Math.max(price, 0), delta, gamma, vega, theta, rho }
}

export interface OptionRef {
  underlying: string // streamer symbol of underlying
  expiration: string // yyyy-mm-dd
  call: boolean
  strike: number
}

export function roundTick(p: number, tick: number) {
  return Math.max(tick, Math.round(p / tick) * tick)
}

export function nextFridays(count: number, from = new Date()): string[] {
  const out: string[] = []
  const d = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate()))
  while (out.length < count) {
    d.setUTCDate(d.getUTCDate() + 1)
    if (d.getUTCDay() === 5) out.push(d.toISOString().slice(0, 10))
  }
  return out
}

export function strikeStep(price: number) {
  if (price < 25) return 0.5
  if (price < 100) return 1
  if (price < 300) return 2.5
  if (price < 1000) return 5
  return price < 5000 ? 10 : 25
}

export class MockMarket {
  readonly underlyings = new Map<string, Underlying>()
  private r = rng(0.1234)

  constructor() {
    for (const s of Object.keys(KNOWN)) this.equity(s)
  }

  equity(symbol: string): Underlying {
    let u = this.underlyings.get(symbol)
    if (u) return u
    const [price, description] = KNOWN[symbol] ?? [20 + hash(symbol) * 400, `${symbol} Corp.`]
    const prevClose = price * (1 + (hash(symbol + 'c') - 0.5) * 0.04)
    u = {
      symbol,
      streamer: symbol,
      kind: 'equity',
      price,
      prevClose,
      open: prevClose * (1 + (hash(symbol + 'o') - 0.5) * 0.01),
      high: Math.max(price, prevClose),
      low: Math.min(price, prevClose),
      volume: Math.floor(1e6 + hash(symbol + 'v') * 5e7),
      vol: 0.18 + hash(symbol + 'iv') * 0.45,
      tick: 0.01,
      multiplier: 1,
      description
    }
    this.underlyings.set(symbol, u)
    return u
  }

  /** Futures contracts for a product: next 4 quarterly (or monthly for CL/GC). */
  futuresFor(code: string) {
    const p = FUTURE_PRODUCTS.find((f) => f.code === code)
    if (!p) return []
    const now = new Date()
    const quarterly = ['ES', 'NQ', 'RTY', 'MES', 'ZB'].includes(code)
    const out = []
    let y = now.getUTCFullYear()
    let m = now.getUTCMonth() + (now.getUTCDate() > 15 ? 1 : 0)
    while (out.length < 4) {
      if (m > 11) {
        m -= 12
        y++
      }
      if (!quarterly || m % 3 === 2) {
        const yy = String(y).slice(-2)
        const symbol = `/${code}${MONTHS[m]}${yy.slice(-1)}`
        const streamer = `/${code}${MONTHS[m]}${yy}:${p.exchange}`
        const exp = new Date(Date.UTC(y, m, 19)).toISOString().slice(0, 10)
        out.push({ symbol, streamer, exp, product: p, active: out.length === 0 })
      }
      m++
    }
    return out
  }

  future(symbol: string): Underlying | undefined {
    const code = symbol.replace(/^\//, '').replace(/[FGHJKMNQUVXZ]\d{1,2}(:\w+)?$/, '')
    const p = FUTURE_PRODUCTS.find((f) => f.code === code)
    if (!p) return undefined
    const c = this.futuresFor(code).find((x) => x.symbol === symbol || x.streamer === symbol)
    if (!c) return undefined
    let u = this.underlyings.get(c.streamer)
    if (u) return u
    const contango = 1 + this.futuresFor(code).indexOf(c) * 0.004
    const price = roundTick(p.price * contango, p.tick)
    u = {
      symbol: c.symbol,
      streamer: c.streamer,
      kind: 'future',
      price,
      prevClose: price * (1 + (hash(c.symbol) - 0.5) * 0.02),
      open: price,
      high: price,
      low: price,
      volume: Math.floor(1e5 + hash(c.symbol + 'v') * 1e6),
      vol: code === 'CL' ? 0.35 : code === 'ZB' ? 0.1 : 0.17,
      tick: p.tick,
      multiplier: p.multiplier,
      description: p.description
    }
    this.underlyings.set(c.streamer, u)
    return u
  }

  /** Lookup by streamer symbol, creating equities on the fly. */
  underlyingByStreamer(s: string): Underlying | undefined {
    const u = this.underlyings.get(s)
    if (u) return u
    if (s.startsWith('/')) return this.future(s)
    if (/^[A-Z][A-Z0-9./]{0,6}$/.test(s)) return this.equity(s)
    return undefined
  }

  /** `.AAPL260116C150` or `./ESH27 ... :XCME` style -> option reference */
  parseOptionStreamer(s: string): OptionRef | undefined {
    let m = /^\.([A-Z0-9]+)(\d{6})([CP])([\d.]+)$/.exec(s)
    if (m) {
      const root = m[1] === 'SPXW' ? 'SPX' : m[1]
      return { underlying: root, expiration: `20${m[2].slice(0, 2)}-${m[2].slice(2, 4)}-${m[2].slice(4)}`, call: m[3] === 'C', strike: Number(m[4]) }
    }
    // mock future-option streamer: ./ESH27C6800:XCME@2027-03-19
    m = /^\.\/([A-Z]+[FGHJKMNQUVXZ]\d{2}:\w+)([CP])([\d.]+)@(\d{4}-\d{2}-\d{2})$/.exec(s)
    if (m) return { underlying: `/${m[1]}`, expiration: m[4], call: m[2] === 'C', strike: Number(m[3]) }
    return undefined
  }

  optionQuote(ref: OptionRef) {
    const u = this.underlyingByStreamer(ref.underlying)
    if (!u) return undefined
    const T = Math.max(0, (Date.parse(ref.expiration + 'T21:00:00Z') - Date.now()) / (365 * 86400_000))
    const moneyness = Math.log(ref.strike / u.price)
    const iv = Math.max(0.05, u.vol * (1 + 0.8 * moneyness * moneyness - 0.25 * moneyness))
    const g = blackScholes(u.price, ref.strike, T, iv, ref.call)
    const tick = g.price < 3 ? 0.01 : 0.05
    const spread = Math.max(tick, g.price * 0.015)
    const bid = Math.max(0, roundTick(g.price - spread / 2, tick))
    const ask = roundTick(Math.max(g.price + spread / 2, bid + tick), tick)
    return { ...g, iv, bid, ask, theo: g.price, u }
  }

  equityQuote(u: Underlying) {
    const spread = u.kind === 'future' ? u.tick : Math.max(0.01, roundTick(u.price * 0.0001, 0.01))
    const bid = roundTick(u.price - spread / 2, u.tick)
    return { bid, ask: roundTick(bid + spread, u.tick) }
  }

  /** Advance every underlying one step of `dtSec` seconds. */
  step(dtSec: number) {
    const k = Math.sqrt(dtSec / (252 * 6.5 * 3600))
    for (const u of this.underlyings.values()) {
      const move = u.price * u.vol * k * gauss(this.r) * 3
      u.price = Math.max(u.tick, roundTick(u.price + move, u.tick))
      if (u.price > u.high) u.high = u.price
      if (u.price < u.low) u.low = u.price
      u.volume += Math.floor(this.r() * 500)
    }
  }

  /** Deterministic synthetic history ending at the current price. */
  candles(u: Underlying, periodSec: number, fromMs: number) {
    const now = Math.floor(Date.now() / 1000)
    const end = now - (now % periodSec)
    const start = Math.max(Math.floor(fromMs / 1000), end - periodSec * 1500)
    const n = Math.max(1, Math.floor((end - start) / periodSec) + 1)
    const r = rng(hash(u.symbol + periodSec))
    const sigma = u.vol * Math.sqrt(periodSec / (252 * 6.5 * 3600))
    const closes = new Array<number>(n)
    closes[n - 1] = u.price
    for (let i = n - 2; i >= 0; i--) closes[i] = Math.max(u.tick, closes[i + 1] * (1 - sigma * gauss(r)))
    const bars = []
    for (let i = 0; i < n; i++) {
      const close = roundTick(closes[i], u.tick)
      const open = roundTick(i ? closes[i - 1] : close, u.tick)
      const wig = Math.abs(sigma * close * gauss(r)) * 0.6
      bars.push({
        time: (start - (start % periodSec) + i * periodSec) * 1000,
        open,
        high: roundTick(Math.max(open, close) + wig, u.tick),
        low: roundTick(Math.max(u.tick, Math.min(open, close) - wig), u.tick),
        close,
        volume: Math.floor(1000 + r() * 50000),
        // Implied vol drifts around the underlying's vol so IV-rank jobs have data.
        impVolatility: Math.round(u.vol * (0.75 + 0.5 * (0.5 + 0.5 * Math.sin(i / 23 + hash(u.symbol) * 6))) * 1e4) / 1e4
      })
    }
    return bars
  }
}

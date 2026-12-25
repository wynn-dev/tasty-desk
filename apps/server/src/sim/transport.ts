import { ApiError, buildOcc, occToStreamer, rootUnderlying, underlyingSymbol, type Query, type Transport } from '@tasty-desk/core'
import { signedNet } from '@tasty-desk/core/pricing'
import { newYorkDate } from '@tasty-desk/core/pnl'
import type { LegAction } from '@tasty-desk/core/types'
import { daysBetween, easternDateOf, yearsToExpiry } from '@tasty-desk/core/options'
import { FUTURE_PRODUCTS, isAdjustedRoot, MockMarket, nextFridays, simExpirations, strikeStep, thirdFriday, type SimExpiration } from './market'
import { MockStreamServer } from './streamServer'

/** The simulator has two accounts so account routing is exercised end to end. */
const prefix = process.env.TDSRV_SIM_ACCOUNT_PREFIX || '5WT'
export const SIM_ACCOUNTS = [
  { number: `${prefix}00001`, nickname: 'Simulator', type: 'Individual', authority: 'owner' },
  { number: `${prefix}00002`, nickname: 'Simulator IRA', type: 'Traditional IRA', authority: 'owner' }
] as const
const ACCT = SIM_ACCOUNTS[0].number
const PER_PAGE_MAX = 200
/** Price steps, as the API sends them; the simulated market quotes on them. */
const STOCK_TICKS = [{ threshold: '1.0', value: '0.0001' }, { value: '0.01' }]
const OPTION_TICKS = [{ threshold: '3.0', value: '0.01' }, { value: '0.05' }]

/**
 * What tastytrade does, as it documents, to a "to Close" leg with no position to close
 * (developer.tastytrade.com, "Open/Close correction"): it warns, and routes it as "to Open".
 * An order that asks for strict validation is refused instead. More than is held never closes.
 */
export function openCloseCorrection(body: any, held: (symbol: string) => number) {
  const strict = body?.['advanced-instructions']?.['strict-position-effect-validation'] === true
  const errors: { code: string; message: string }[] = []
  const warnings: { code: string; message: string }[] = []
  const legs = ((body?.legs ?? []) as any[]).map((l) => {
    const [side, effect] = String(l.action).split(' to ')
    const there = effect === 'Close' ? held(l.symbol) * (side === 'Buy' ? -1 : 1) : Infinity
    if (there >= Number(l.quantity)) return l
    const none = 'You cannot route a closing order without an existing position to close.'
    if (there > 0) errors.push({ code: 'cannot_close_more_than_existing_position', message: `You cannot close more than ${there} for ${l.symbol}.` })
    else if (strict) errors.push({ code: 'closing_with_no_position_error', message: none })
    else {
      warnings.push({ code: 'closing_with_no_position', message: `${none} This order will be updated to a ${side} to Open order when routed.` })
      return { ...l, action: `${side} to Open` }
    }
    return l
  })
  return { errors, warnings, legs }
}

/**
 * Test hooks: make the next matching request misbehave the way a real
 * network or broker can. Each entry is consumed once.
 */
export interface SimFault {
  /** which requests: 'submit' (orders + complex-orders POST), 'replace', 'cancel', 'dry-run', 'list' */
  on: 'submit' | 'replace' | 'cancel' | 'dry-run' | 'list'
  /**
   * - place-then-fail: do the action, then fail like a dropped connection (uncertain)
   * - fail-before: fail like a dropped connection without doing anything (uncertain)
   * - malformed: do the action, answer 2xx with an unreadable body
   * - reject-later: accept, then reject the order a moment later (late broker rejection)
   * - fill-first: fill (part of) the target order just before handling the request
   * - reach-exits-then-fail: a group cancel that gets as far as Cancel Requested on the exits, leaves the trigger, and fails like a dropped connection
   * - fail-page: fail the second page of a list
   */
  kind: 'place-then-fail' | 'fail-before' | 'malformed' | 'reject-later' | 'fill-first' | 'reach-exits-then-fail' | 'fail-page'
}

interface MockPos {
  symbol: string
  type: string
  underlying: string
  qty: number // signed
  avg: number
  mult: number
  close: number
  /** what a New York day with additions is measured from: `close`, blended with the prices of what was added */
  blend?: { price: number; date: string }
  createdAt: string
  /** what the closes of one New York day made */
  realized?: { gain: number; date: string }
}

const dayBasis = (p: MockPos) => (p.blend?.date === newYorkDate(Date.now()) ? p.blend.price : p.close)

const iso = () => new Date().toISOString()
const gcdInt = (a: number, b: number): number => (b ? gcdInt(b, a % b) : Math.abs(a))
const fx = (n: number) => String(Number(n.toFixed(6)))
/** stable pseudo-random 0..1 per key */
function hash01(s: string) {
  let h = 2166136261
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619)
  return (h >>> 0) / 4294967296
}

const counter = () => {
  const last: Record<string, number> = {}
  return (of: string, first: number) => (last[of] = (last[of] ?? first - 1) + 1)
}

/**
 * In-process emulation of the tastytrade REST API for the simulator.
 * Response bodies use the real dasherized shapes so the production mappers
 * are what parse them.
 */
export class MockTransport implements Transport {
  readonly market = new MockMarket()
  readonly server = new MockStreamServer(this.market)
  private cash = new Map<string, number>(SIM_ACCOUNTS.map((a) => [a.number, 100_000]))
  /** account -> symbol -> position */
  private books = new Map<string, Map<string, MockPos>>(SIM_ACCOUNTS.map((a) => [a.number, new Map()]))
  /** the positions closed since the start, by account and symbol */
  private closed = new Map<string, Map<string, MockPos>>(SIM_ACCOUNTS.map((a) => [a.number, new Map()]))
  private orders = new Map<number, any>()
  private fillTimer: ReturnType<typeof setInterval> | null = null
  /** pending fault injections (tests) */
  faults: SimFault[] = []
  /** every state-changing request that reached the broker (tests count them) */
  readonly mutations: { method: string; path: string; body?: unknown; at: number }[] = []
  /** auto-matching of resting orders against the market (tests may pause it) */
  matching = true

  /** `number` gives the next order or group number (kept by the server, so that no run of the simulator repeats one of an earlier run). */
  constructor(private number: (of: 'order' | 'complex', first: number) => number = counter()) {}

  async start() {
    await this.server.start()
    // seed a few positions so every panel has something to show
    this.seedPosition(ACCT, 'AAPL', 'Equity', 'AAPL', 100, 265, 1)
    this.seedPosition(ACCT, 'SPY', 'Equity', 'SPY', -50, 690, 1)
    const fut = this.market.futuresFor('ES')[0]
    this.seedPosition(ACCT, fut.symbol, 'Future', '/ES', 1, fut.product.price - 20, 50)
    const exp = nextFridays(4)[2]
    const strike = Math.round(this.market.equity('NVDA').price / 5) * 5
    this.seedPosition(ACCT, buildOcc({ root: 'NVDA', expiration: exp, type: 'P', strike }), 'Equity Option', 'NVDA', -2, 4.1, 100)
    this.seedPosition(SIM_ACCOUNTS[1].number, 'MSFT', 'Equity', 'MSFT', 40, 410, 1)
    this.fillTimer = setInterval(() => this.matching && this.matchOrders(), 400)
  }

  private takeFault(on: SimFault['on']): SimFault['kind'] | undefined {
    const i = this.faults.findIndex((f) => f.on === on)
    if (i < 0) return undefined
    return this.faults.splice(i, 1)[0].kind
  }

  private book(acct: string) {
    const b = this.books.get(acct)
    if (!b) throw new ApiError('Account not found', 404, 'record_not_found')
    return b
  }

  /** Orders the simulator holds (tests). */
  allOrders(): any[] {
    return [...this.orders.values()]
  }

  /** Fill (part of) an order now, at the market (tests: partial fills during replace / cancel). */
  fillNow(id: number, fraction = 1) {
    const o = this.orders.get(id)
    if (!o) return
    const quotes = (o.legs as any[]).map((l) => this.quote(l.symbol, l['instrument-type']))
    if (quotes.some((q) => !q)) return
    this.fill(o, quotes as { bid: number; ask: number; mark: number }[], fraction)
  }

  close() {
    if (this.fillTimer) clearInterval(this.fillTimer)
    this.server.stop()
  }

  get streamerUrl() {
    return `ws://127.0.0.1:${this.server.port}/account`
  }

  async accessToken() {
    return 'mock-access-token'
  }

  private seedPosition(acct: string, symbol: string, type: string, underlying: string, qty: number, avg: number, mult: number) {
    this.book(acct).set(symbol, { symbol, type, underlying, qty, avg, mult, close: avg, createdAt: iso() })
  }

  // ------------------------------------------------------------ pricing

  private streamerOf(symbol: string, type: string): string {
    if (type === 'Equity Option') return occToStreamer(symbol) ?? symbol
    if (type === 'Future') return this.market.future(symbol)?.streamer ?? symbol
    if (type === 'Future Option') return this.foStreamer(symbol) ?? symbol
    return symbol
  }

  /** mock future option symbol: `./ESH7 ESH7 270319C6800` */
  private foStreamer(symbol: string) {
    const m = /^\.\/(\S+)\s+\S+\s+(\d{6})([CP])([\d.]+)$/.exec(symbol)
    if (!m) return undefined
    const fut = this.market.future(`/${m[1]}`)
    if (!fut) return undefined
    return `.${fut.streamer}${m[3]}${m[4]}@20${m[2].slice(0, 2)}-${m[2].slice(2, 4)}-${m[2].slice(4)}`
  }

  private quote(symbol: string, type: string) {
    const s = this.streamerOf(symbol, type)
    const opt = s.startsWith('.') ? this.market.parseOptionStreamer(s) : undefined
    if (opt) {
      const q = this.market.optionQuote(opt)
      return q ? { bid: q.bid, ask: q.ask, mark: q.theo } : undefined
    }
    const u = this.market.underlyingByStreamer(s)
    if (!u) return undefined
    const q = this.market.equityQuote(u)
    return { ...q, mark: u.price }
  }

  // ------------------------------------------------------------ JSON shapes

  private positionJson(acct: string, p: MockPos) {
    return {
      'account-number': acct,
      symbol: p.symbol,
      'instrument-type': p.type,
      'underlying-symbol': p.underlying,
      quantity: fx(Math.abs(p.qty)),
      'quantity-direction': p.qty < 0 ? 'Short' : p.qty ? 'Long' : 'Zero',
      'close-price': fx(p.close),
      'average-daily-market-close-price': fx(dayBasis(p)),
      'average-open-price': fx(p.avg),
      multiplier: p.mult,
      'realized-day-gain': fx(Math.abs(p.realized?.gain ?? 0)),
      'realized-day-gain-effect': !p.realized?.gain ? 'None' : p.realized.gain < 0 ? 'Debit' : 'Credit',
      'realized-day-gain-date': p.realized?.date,
      'created-at': p.createdAt,
      'updated-at': iso()
    }
  }

  private balancesJson(acct: string) {
    let longV = 0
    let shortV = 0
    const cash = this.cash.get(acct) ?? 0
    for (const p of this.book(acct).values()) {
      const q = this.quote(p.symbol, p.type)
      const v = (q?.mark ?? p.avg) * p.qty * p.mult
      if (p.type === 'Future') continue
      if (v >= 0) longV += v
      else shortV += -v
    }
    const netLiq = cash + longV - shortV
    const maint = (longV + shortV) * 0.3
    return {
      'account-number': acct,
      'cash-balance': fx(cash),
      'net-liquidating-value': fx(netLiq),
      'equity-buying-power': fx(Math.max(0, (netLiq - maint) * 2)),
      'derivative-buying-power': fx(Math.max(0, netLiq - maint)),
      'day-trading-buying-power': fx(Math.max(0, (netLiq - maint) * 4)),
      'maintenance-requirement': fx(maint),
      'maintenance-excess': fx(netLiq - maint),
      'pending-cash': '0',
      'pending-cash-effect': 'None',
      'updated-at': iso()
    }
  }

  private push(type: string, data: unknown) {
    this.server.pushAccount({ type, data, timestamp: Date.now() })
  }

  // ------------------------------------------------------------ orders

  /** Signed dollars (debit positive), priced per gcd spread unit like the real API. */
  private orderCost(body: any) {
    const legs = (body.legs ?? []) as any[]
    if (!legs.length) return 0
    const pl = legs.map((l) => ({ action: l.action as LegAction, quantity: Number(l.quantity) }))
    const units = legs.length === 1 ? Number(legs[0].quantity) : pl.map((l) => l.quantity).reduce((a, b) => gcdInt(a, b))
    const mult = this.multOf(legs[0].symbol, legs[0]['instrument-type'])
    if (body.price !== undefined) {
      const sign = legs.length === 1 ? (String(legs[0].action).startsWith('Buy') ? 1 : -1) : body['price-effect'] === 'Credit' ? -1 : 1
      return sign * Number(body.price) * units * mult
    }
    const net = signedNet(pl, legs.map((l) => this.quote(l.symbol, l['instrument-type'])?.mark))
    return (net?.net ?? 0) * units * mult
  }

  private multOf(symbol: string, type: string) {
    if (type === 'Equity Option') return 100
    if (type === 'Future') return this.market.future(symbol)?.multiplier ?? 1
    if (type === 'Future Option') return 50
    return 1
  }

  private validate(acct: string, body: any): { code: string; message: string }[] {
    const errs: { code: string; message: string }[] = []
    if (!body?.legs?.length) errs.push({ code: 'missing_legs', message: 'Order must have at least one leg' })
    for (const l of body?.legs ?? []) {
      if (!this.quote(l.symbol, l['instrument-type'])) errs.push({ code: 'invalid_symbol', message: `Unknown symbol ${l.symbol}` })
    }
    errs.push(...this.corrected(acct, body).errors)
    if ((body['order-type'] === 'Limit' || body['order-type'] === 'Stop Limit') && body.price === undefined)
      errs.push({ code: 'price_required', message: 'Limit orders require a price' })
    if (body['time-in-force'] === 'GTD' && !body['gtc-date']) errs.push({ code: 'gtc_date_required', message: 'GTD orders require a gtc-date' })
    return errs
  }

  private corrected(acct: string, body: any) {
    return openCloseCorrection(body, (symbol) => this.book(acct).get(symbol)?.qty ?? 0)
  }

  private dryRun(acct: string, body: any) {
    const errors = this.validate(acct, body)
    if (errors.length) throw new ApiError('Order failed preflight checks', 422, 'preflight_check_failure', errors)
    const cost = this.orderCost(body)
    const bp = Number(this.balancesJson(acct)['derivative-buying-power'])
    const contracts = (body.legs ?? []).reduce((a: number, l: any) => a + (l['instrument-type'].includes('Option') ? Number(l.quantity) : 0), 0)
    const fees = contracts * 1.0 + 0.1
    const warnings = [...this.corrected(acct, body).warnings, ...(cost > bp ? [{ code: 'insufficient_bp', message: 'This order would exceed your buying power' }] : [])]
    return {
      data: {
        order: { ...body, status: 'Received', 'account-number': acct },
        warnings,
        'buying-power-effect': {
          'change-in-buying-power': fx(Math.abs(cost)),
          'change-in-buying-power-effect': cost >= 0 ? 'Debit' : 'Credit',
          'new-buying-power': fx(bp - cost),
          'new-buying-power-effect': 'Credit',
          'change-in-margin-requirement': fx(Math.abs(cost) * 0.25),
          'change-in-margin-requirement-effect': 'Debit'
        },
        'fee-calculation': { 'total-fees': fx(fees), 'total-fees-effect': 'Debit' }
      }
    }
  }

  private createOrder(acct: string, body: any, extra: Record<string, unknown> = {}) {
    const id = this.number('order', 1000)
    const o = {
      id,
      'account-number': acct,
      'time-in-force': body['time-in-force'],
      'order-type': body['order-type'],
      price: body.price,
      'price-effect': body['price-effect'],
      'stop-trigger': body['stop-trigger'],
      'gtc-date': body['gtc-date'],
      size: body.legs?.[0]?.quantity,
      'underlying-symbol': this.underlyingOf(body.legs?.[0]),
      status: 'Live',
      cancellable: true,
      editable: true,
      edited: false,
      'external-identifier': body['external-identifier'],
      'received-at': iso(),
      'updated-at': Date.now(),
      legs: (body.legs ?? []).map((l: any) => ({ ...l, 'remaining-quantity': l.quantity, fills: [] })),
      ...extra
    }
    this.orders.set(id, o)
    this.prune()
    this.push('Order', o)
    return o
  }

  private placeOrder(acct: string, body: any) {
    this.dryRun(acct, body)
    const o = this.createOrder(acct, { ...body, legs: this.corrected(acct, body).legs })
    if (o['order-type'] === 'Market') setTimeout(() => this.matching && this.matchOrders(), 150)
    return { order: o, warnings: [] }
  }

  private placeComplex(acct: string, body: any) {
    this.dryRun(acct, body['trigger-order'])
    const cid = this.number('complex', 50)
    const trig = this.createOrder(acct, body['trigger-order'], { 'complex-order-id': cid, 'complex-order-tag': `${body.type}::trigger-order` })
    const group = `oco-${cid}`
    const kids = (body.orders ?? []).map((ob: any) => {
      const k = this.createOrder(acct, ob, { 'complex-order-id': cid, 'complex-order-tag': `${body.type}::order`, 'trigger-id': trig.id, 'oco-group': body.orders.length > 1 ? group : undefined })
      this.setStatus(k, 'Contingent')
      return k
    })
    return { 'complex-order': { id: cid, type: body.type, 'trigger-order': trig, orders: kids } }
  }

  private underlyingOf(l: any) {
    if (!l) return ''
    if (l['instrument-type'] === 'Equity Option') return underlyingSymbol(l.symbol)
    if (l['instrument-type'] === 'Future') return l.symbol.replace(/[FGHJKMNQUVXZ]\d$/, '')
    return l.symbol
  }

  /** Keep the simulator's order book bounded: drop old terminal orders. */
  private prune() {
    if (this.orders.size < 2000) return
    const cutoff = Date.now() - 86400_000
    for (const [id, o] of this.orders) if (['Filled', 'Cancelled', 'Rejected', 'Expired'].includes(o.status) && Number(o['updated-at']) < cutoff) this.orders.delete(id)
    if (this.orders.size < 2000) return
    const terminal = [...this.orders.values()].filter((o) => ['Filled', 'Cancelled', 'Rejected', 'Expired'].includes(o.status))
    for (const o of terminal.slice(0, terminal.length - 1000)) this.orders.delete(o.id)
  }

  private setStatus(o: any, status: string) {
    o.status = status
    o['updated-at'] = Math.max(Date.now(), Number(o['updated-at'] ?? 0) + 1)
    o.cancellable = o.editable = status === 'Live' || status === 'Contingent'
    if (['Filled', 'Cancelled', 'Rejected', 'Expired'].includes(status)) {
      o['terminal-at'] = iso()
      o.cancellable = o.editable = false
    }
    this.push('Order', o)
  }

  private matchOrders() {
    for (const o of this.orders.values()) {
      if (o.status !== 'Live') continue
      const legs = o.legs as any[]
      const quotes = legs.map((l) => this.quote(l.symbol, l['instrument-type']))
      if (quotes.some((q) => !q)) continue
      const pl = legs.map((l) => ({ action: l.action as LegAction, quantity: Number(l.quantity) }))
      // Natural price per spread unit (gcd-normalized ratios), signed: debit positive.
      const nat = signedNet(pl, legs.map((l, i) => (String(l.action).startsWith('Buy') ? quotes[i]!.ask : quotes[i]!.bid)))
      if (!nat) continue
      const type = o['order-type']
      const credit = legs.length === 1 ? !String(legs[0].action).startsWith('Buy') : o['price-effect'] === 'Credit'
      const limitOk = (p: number) => (credit ? -nat.net >= p - 1e-9 : nat.net <= p + 1e-9)
      let fillable = false
      if (type === 'Market') fillable = true
      else if (type === 'Limit') fillable = limitOk(Number(o.price))
      else if (type === 'Stop' || type === 'Stop Limit') {
        if (!o.triggered) {
          const trig = Number(o['stop-trigger'])
          const last = quotes[0]!.mark
          // a buy stop triggers at or above, a sell stop at or below
          o.triggered = credit ? last <= trig : last >= trig
        }
        // Stop: market once triggered. Stop Limit: a limit order once triggered.
        if (o.triggered) fillable = type === 'Stop' ? true : limitOk(Number(o.price))
      }
      if (fillable) this.fill(o, quotes as { bid: number; ask: number; mark: number }[])
    }
  }

  private fill(o: any, quotes: { bid: number; ask: number }[], fraction = 1) {
    const acct = o['account-number'] as string
    const book = this.book(acct)
    const legs = o.legs as any[]
    let complete = true
    legs.forEach((l, i) => {
      const buy = String(l.action).startsWith('Buy')
      const px = buy ? quotes[i].ask : quotes[i].bid
      const remaining = Number(l['remaining-quantity'] ?? l.quantity)
      const qty = fraction >= 1 ? remaining : Math.max(1, Math.floor(remaining * fraction))
      if (qty <= 0) return
      const mult = this.multOf(l.symbol, l['instrument-type'])
      l.fills = [...(l.fills ?? []), { 'fill-price': fx(px), quantity: String(qty), 'filled-at': iso() }]
      l['remaining-quantity'] = String(remaining - qty)
      if (remaining - qty > 0) complete = false
      const signed = buy ? qty : -qty
      const p = book.get(l.symbol)
      if (l['instrument-type'] !== 'Future') this.cash.set(acct, (this.cash.get(acct) ?? 0) - signed * px * mult)
      if (!p) {
        book.set(l.symbol, { symbol: l.symbol, type: l['instrument-type'], underlying: this.underlyingOf(l), qty: signed, avg: px, mult, close: px, createdAt: iso(), realized: this.closed.get(acct)!.get(l.symbol)?.realized })
        this.closed.get(acct)!.delete(l.symbol)
      } else {
        const nq = p.qty + signed
        const date = newYorkDate(Date.now())
        if (Math.sign(signed) !== Math.sign(p.qty)) {
          const gain = (px - dayBasis(p)) * Math.sign(p.qty) * Math.min(Math.abs(signed), Math.abs(p.qty)) * mult
          p.realized = { gain: gain + (p.realized?.date === date ? p.realized.gain : 0), date }
        }
        if (nq === 0) {
          if (l['instrument-type'] === 'Future') this.cash.set(acct, (this.cash.get(acct) ?? 0) + (px - p.avg) * p.qty * mult)
          book.delete(l.symbol)
          p.qty = 0
          this.closed.get(acct)!.set(l.symbol, p)
          this.push('CurrentPosition', this.positionJson(acct, p))
          return
        }
        if (Math.sign(nq) === Math.sign(p.qty) && Math.abs(nq) > Math.abs(p.qty)) {
          p.avg = (p.avg * p.qty + px * signed) / nq
          p.blend = { price: (dayBasis(p) * p.qty + px * signed) / nq, date }
        } else if (Math.sign(nq) !== Math.sign(p.qty)) {
          p.avg = px
          p.blend = { price: px, date }
        }
        p.qty = nq
      }
      this.push('CurrentPosition', this.positionJson(acct, book.get(l.symbol)!))
    })
    if (!complete) {
      o['updated-at'] = Math.max(Date.now(), Number(o['updated-at'] ?? 0) + 1)
      this.push('Order', o)
      this.push('AccountBalance', this.balancesJson(acct))
      return
    }
    this.setStatus(o, 'Filled')
    this.push('AccountBalance', this.balancesJson(acct))
    // a replacement waiting on this order is aborted when the original fills
    for (const r of this.orders.values()) if (r['replaces-order-id'] === o.id && (r.status === 'Contingent' || r.status === 'Received')) this.setStatus(r, 'Rejected')
    // trigger contingent children of a filled OTO/OTOCO trigger
    for (const child of this.orders.values()) if (child['trigger-id'] === o.id && child.status === 'Contingent') this.setStatus(child, 'Live')
    // OCO: cancel siblings
    if (o['oco-group']) for (const sib of this.orders.values()) if (sib !== o && sib['oco-group'] === o['oco-group'] && (sib.status === 'Live' || sib.status === 'Contingent')) this.setStatus(sib, 'Cancelled')
  }

  // ------------------------------------------------------------ chains

  /** Strikes around the money, wider (and coarser) for longer expirations: about ±3σ, 15-60 per side. */
  private strikesFor(price: number, iv: number, T: number) {
    let step = strikeStep(price)
    const span = 3 * iv * Math.sqrt(Math.max(T, 1 / 365)) * price
    let half = Math.ceil(span / step)
    while (half > 60) {
      step *= 2
      half = Math.ceil(span / step)
    }
    half = Math.max(15, half)
    const center = Math.round(price / step) * step
    const out: number[] = []
    for (let i = -half; i <= half; i++) {
      const k = Number((center + i * step).toFixed(2))
      if (k > 0) out.push(k)
    }
    return out
  }

  private equityChain(name: string) {
    if (isAdjustedRoot(name)) return []
    const u = this.market.equity(name)
    const symbol = u.symbol
    const now = Date.now()
    const today = easternDateOf(now)
    const byRoot = new Map<string, SimExpiration[]>()
    for (const e of simExpirations(symbol, now)) {
      // OCC roots have no slash: BRK/B is BRKB
      const root = e.root.replace('/', '')
      // no options rather than ones that would be priced on another equity
      if (!/^[A-Z0-9]{1,6}$/.test(root) || rootUnderlying(root) !== symbol) continue
      const list = byRoot.get(root) ?? []
      list.push(e)
      byRoot.set(root, list)
    }
    return [...byRoot].map(([root, exps]) => ({
      'underlying-symbol': symbol,
      'root-symbol': root,
      'option-chain-type': 'Standard',
      'shares-per-contract': 100,
      'tick-sizes': OPTION_TICKS,
      deliverables: [{ 'root-symbol': root, 'deliverable-type': symbol === 'SPX' ? 'Index' : 'Shares', amount: '100', percent: '100', symbol }],
      expirations: exps.map((e) => {
        const T = yearsToExpiry(e.date, e.settlement, now)
        return {
          'expiration-type': e.type,
          'expiration-date': e.date,
          'days-to-expiration': daysBetween(today, e.date),
          'settlement-type': e.settlement,
          strikes: this.strikesFor(u.price, this.market.atmVol(u, T, e.date), T).map((k) => {
            const call = buildOcc({ root, expiration: e.date, type: 'C', strike: k })
            const put = buildOcc({ root, expiration: e.date, type: 'P', strike: k })
            return { 'strike-price': fx(k), call, 'call-streamer-symbol': occToStreamer(call), put, 'put-streamer-symbol': occToStreamer(put) }
          })
        }
      })
    }))
  }

  /** `/market-metrics`, shaped like tastytrade's (numbers as strings, 30-day IV/HV in percent). */
  private marketMetrics(symbols: string[]) {
    const now = Date.now()
    return symbols
      .filter((s) => /^[A-Z][A-Z0-9./]{0,6}$/.test(s) && !isAdjustedRoot(s))
      .map((name) => {
        const u = this.market.equity(name)
        const symbol = u.symbol
        const iv30 = this.market.atmVol(u, 30 / 365, easternDateOf(now + 30 * 86_400_000))
        const hv30 = u.vol * (0.78 + hash01(symbol + 'hv') * 0.3)
        const rank = hash01(symbol + 'rank')
        const earn = this.market.earningsDate(symbol, now)
        const div = this.market.dividend(symbol, now)
        const exps = simExpirations(symbol, now).filter((e, i, all) => all.findIndex((x) => x.date === e.date && x.settlement === e.settlement) === i)
        return {
          symbol: name,
          'implied-volatility-index': fx(iv30),
          'implied-volatility-index-15-day': fx(this.market.atmVol(u, 15 / 365)),
          'implied-volatility-index-5-day-change': fx((hash01(symbol + '5d') - 0.5) * 0.03),
          'implied-volatility-index-rank': fx(rank),
          'tos-implied-volatility-index-rank': fx(Math.min(1, rank * 0.93)),
          'tw-implied-volatility-index-rank': fx(rank),
          'implied-volatility-index-rank-source': 'tos',
          'implied-volatility-percentile': fx(Math.min(1, rank * 1.25)),
          'implied-volatility-30-day': fx(iv30 * 100),
          'historical-volatility-30-day': fx(hv30 * 100),
          'historical-volatility-60-day': fx(hv30 * 104),
          'historical-volatility-90-day': fx(hv30 * 109),
          'iv-hv-30-day-difference': fx((iv30 - hv30) * 100),
          'liquidity-rating': ['SPY', 'QQQ', 'IWM', 'SPX', 'AAPL', 'TSLA', 'NVDA', 'AMZN'].includes(symbol) ? 4 : 1 + Math.floor(hash01(symbol + 'liq') * 3),
          'liquidity-rank': fx(hash01(symbol + 'lr')),
          beta: fx(['SPY', 'SPX'].includes(symbol) ? 1 : 0.6 + hash01(symbol + 'beta') * 1.2),
          'corr-spy-3month': fx(['SPY', 'SPX'].includes(symbol) ? 1 : 0.3 + hash01(symbol + 'corr') * 0.6),
          'dividend-yield': fx(div.yield),
          ...(div.exDate ? { 'dividend-ex-date': div.exDate, 'dividend-pay-date': div.payDate } : {}),
          earnings: earn ? { visible: true, estimated: true, 'late-flag': 0, 'expected-report-date': earn, 'time-of-day': hash01(symbol + 'tod') > 0.5 ? 'AMC' : 'BTO' } : { visible: false },
          lendability: 'Easy To Borrow',
          'borrow-rate': '0.0',
          'option-expiration-implied-volatilities': exps.map((e) => ({
            'expiration-date': e.date,
            'option-chain-type': 'Standard',
            'settlement-type': e.settlement,
            // tastytrade's number is its own fit: a touch off our ATM so the cross-check has something to show
            'implied-volatility': fx(this.market.atmVol(u, yearsToExpiry(e.date, e.settlement, now), e.date) * (1 + (hash01(symbol + e.date) - 0.5) * 0.02))
          }))
        }
      })
  }

  private futuresChain(code: string) {
    const futs = this.market.futuresFor(code)
    if (!futs.length) throw new ApiError('Not found', 404)
    const optionChains = futs.slice(0, 2).map((f, i) => {
      const u = this.market.future(f.symbol)!
      // a date's options are on the nearest future still trading then, on that one only
      const exps = nextFridays(6).filter((d) => d <= f.exp && (i === 0 || d > futs[i - 1].exp))
      return {
        'underlying-symbol': f.symbol,
        'root-symbol': `/${code}`,
        'exercise-style': 'American',
        expirations: exps.map((d) => {
          const ymd6 = d.slice(2).replaceAll('-', '')
          const T = yearsToExpiry(d, 'PM')
          const [y, m] = d.split('-').map(Number)
          const monthly = thirdFriday(y, m - 1) === d
          const root = monthly ? code : `${code}W`
          return {
            'underlying-symbol': f.symbol,
            'root-symbol': `/${code}`,
            'option-root-symbol': root,
            'expiration-date': d,
            'days-to-expiration': daysBetween(easternDateOf(Date.now()), d),
            'expiration-type': monthly ? 'Regular' : 'Weekly',
            'settlement-type': 'PM',
            'tick-sizes': OPTION_TICKS,
            strikes: this.strikesFor(u.price, this.market.atmVol(u, T, d), T).map((k) => {
              const call = `.${f.symbol} ${root} ${ymd6}C${k}`
              const put = `.${f.symbol} ${root} ${ymd6}P${k}`
              return {
                'strike-price': fx(k),
                call,
                'call-streamer-symbol': `.${u.streamer}C${k}@${d}`,
                put,
                'put-streamer-symbol': `.${u.streamer}P${k}@${d}`
              }
            })
          }
        })
      }
    })
    return { futures: futs.map((f) => this.futureJson(f)), 'option-chains': optionChains }
  }

  private futureJson(f: ReturnType<MockMarket['futuresFor']>[number]) {
    return {
      symbol: f.symbol,
      'streamer-symbol': f.streamer,
      'product-code': f.product.code,
      'expiration-date': f.exp,
      'active-month': f.active,
      'is-tradeable': true,
      'tick-size': fx(f.product.tick),
      'option-tick-sizes': OPTION_TICKS,
      'notional-multiplier': fx(f.product.multiplier),
      'future-product': { description: f.product.description }
    }
  }

  // ------------------------------------------------------------ router

  async request<T = any>(method: string, path: string, opts: { query?: Query; body?: unknown } = {}): Promise<T> {
    await new Promise((r) => setTimeout(r, 15 + Math.random() * 30))
    const q = opts.query ?? {}
    const arr = (k: string) => {
      const v = q[k]
      return Array.isArray(v) ? v.map(String) : v !== undefined ? [String(v)] : []
    }
    const body = opts.body as any
    const seg = path.split('/').map(decodeURIComponent)
    const r = (data: unknown) => ({ data, context: path }) as T

    if (method === 'GET' && path === '/customers/me/accounts')
      return r({
        items: SIM_ACCOUNTS.map((a) => ({
          account: { 'account-number': a.number, nickname: a.nickname, 'account-type-name': a.type, 'margin-or-cash': 'Margin', 'is-closed': false },
          'authority-level': a.authority
        }))
      })
    if (method === 'GET' && path === '/api-quote-tokens')
      return r({ token: 'mock', 'dxlink-url': `ws://127.0.0.1:${this.server.port}/dxlink`, level: 'simulated' })

    if (seg[1] === 'accounts') {
      const acct = seg[2]
      this.book(acct)
      const tail = seg.slice(3).join('/')
      const mine = () => [...this.orders.values()].filter((o) => o['account-number'] === acct)
      const paged = (items: any[]) => {
        // zero-based page-offset, per-page ≤ 200, pagination at the top level
        const per = Math.min(PER_PAGE_MAX, Number(q['per-page'] ?? 10) || 10)
        const page = Number(q['page-offset'] ?? 0) || 0
        if (page === 1 && this.takeFault('list') === 'fail-page') throw new ApiError('Service unavailable', 503)
        const totalPages = Math.max(1, Math.ceil(items.length / per))
        return {
          data: { items: items.slice(page * per, page * per + per) },
          pagination: { 'per-page': per, 'page-offset': page, 'item-offset': page * per, 'total-items': items.length, 'total-pages': totalPages, 'current-item-count': Math.min(per, Math.max(0, items.length - page * per)) },
          context: path
        } as T
      }
      if (method === 'GET' && tail === 'balances') return r(this.balancesJson(acct))
      if (method === 'GET' && tail === 'positions') return r({ items: [...this.book(acct).values(), ...(q['include-closed-positions'] ? this.closed.get(acct)!.values() : [])].map((p) => this.positionJson(acct, p)) })
      if (method === 'GET' && tail === 'orders/live') {
        const today = Date.now() - 86400_000
        return paged(mine().filter((o) => ['Received', 'Routed', 'In Flight', 'Live', 'Contingent', 'Cancel Requested', 'Replace Requested'].includes(o.status) || Number(o['updated-at']) > today).reverse())
      }
      if (method === 'GET' && tail === 'orders') {
        const since = q['start-date'] ? Date.parse(`${q['start-date']}T00:00:00-05:00`) : 0
        return paged(mine().filter((o) => Date.parse(o['received-at']) >= since).reverse())
      }
      if (method === 'POST' && tail === 'orders/dry-run') {
        if (this.takeFault('dry-run') === 'malformed') return { data: { warnings: [] } } as T
        return r(this.dryRun(acct, body).data)
      }
      if (method === 'POST' && (tail === 'orders' || tail === 'complex-orders')) {
        this.mutations.push({ method, path, body, at: Date.now() })
        const fault = this.takeFault('submit')
        if (fault === 'fail-before') throw new ApiError('Network error: socket hang up', 0, 'network', [], true)
        const out: any = tail === 'orders' ? this.placeOrder(acct, body) : this.placeComplex(acct, body)
        if (fault === 'place-then-fail') throw new ApiError('Network error: socket hang up', 0, 'network', [], true)
        if (fault === 'malformed') return {} as T
        if (fault === 'reject-later') {
          const o = tail === 'orders' ? out.order : out['complex-order']['trigger-order']
          setTimeout(() => {
            o['reject-reason'] = 'Simulated late rejection by the exchange'
            this.setStatus(o, 'Rejected')
          }, 150)
        }
        return r(out)
      }
      if (method === 'POST' && tail === 'complex-orders/dry-run') {
        const res = this.dryRun(acct, body['trigger-order'])
        const { order, ...rest } = res.data
        return r({ ...rest, 'complex-order': { ...body, 'account-number': acct, 'trigger-order': order, orders: body.orders.map((o: any) => ({ ...o, 'account-number': acct })) } })
      }
      if (seg[3] === 'complex-orders' && seg[4]) {
        // like tastytrade's `orders`: a replaced one is not in it
        const group = mine().filter((o) => String(o['complex-order-id']) === seg[4] && !mine().some((x) => x['replaces-order-id'] === o.id))
        if (!group.length) throw new ApiError('Complex order not found', 404, 'record_not_found')
        const trig = group.find((o) => String(o['complex-order-tag']).endsWith('trigger-order'))
        const json = { id: Number(seg[4]), type: String(group[0]['complex-order-tag']).split('::')[0], 'trigger-order': trig, orders: group.filter((o) => o !== trig) }
        if (method === 'GET') return r(json)
        if (method === 'DELETE') {
          this.mutations.push({ method, path, at: Date.now() })
          const fault = this.takeFault('cancel')
          if (fault === 'fail-before') throw new ApiError('Network error: socket hang up', 0, 'network', [], true)
          if (fault === 'fill-first' && trig?.status === 'Live') this.fillNow(trig.id)
          if (fault === 'reach-exits-then-fail') {
            for (const o of group) if (o !== trig && o.status === 'Contingent') this.setStatus(o, 'Cancel Requested')
            throw new ApiError('Network error: socket hang up', 0, 'network', [], true)
          }
          for (const o of group) if (o.status === 'Live' || o.status === 'Contingent' || o.status === 'Received') this.setStatus(o, 'Cancel Requested')
          setTimeout(() => {
            for (const o of group) if (o.status === 'Cancel Requested') this.setStatus(o, 'Cancelled')
          }, 100)
          if (fault === 'place-then-fail') throw new ApiError('Network error: socket hang up', 0, 'network', [], true)
          return r(json)
        }
      }
      if (seg[3] === 'orders' && seg[4]) {
        const o = this.orders.get(Number(seg[4]))
        if (!o || o['account-number'] !== acct) throw new ApiError('Order not found', 404, 'record_not_found')
        if (method === 'GET' && !seg[5]) return r(o)
        if (method === 'POST' && seg[5] === 'dry-run') {
          if (!o.editable) throw new ApiError('Order is not editable', 422, 'order_not_editable')
          return r(this.dryRun(acct, { ...body, legs: o.legs }).data)
        }
        if (method === 'DELETE') {
          this.mutations.push({ method, path, at: Date.now() })
          const fault = this.takeFault('cancel')
          if (fault === 'fail-before') throw new ApiError('Network error: socket hang up', 0, 'network', [], true)
          if (fault === 'fill-first') this.fillNow(o.id, 0.5)
          if (!o.cancellable) throw new ApiError('Order is not cancellable', 422, 'order_not_cancellable')
          // Cancels are asynchronous, like the real API.
          this.setStatus(o, 'Cancel Requested')
          setTimeout(() => o.status === 'Cancel Requested' && this.setStatus(o, 'Cancelled'), 100)
          if (fault === 'place-then-fail') throw new ApiError('Network error: socket hang up', 0, 'network', [], true)
          return r(o)
        }
        if (method === 'PUT') {
          this.mutations.push({ method, path, body, at: Date.now() })
          const fault = this.takeFault('replace')
          if (fault === 'fail-before') throw new ApiError('Network error: socket hang up', 0, 'network', [], true)
          if (fault === 'fill-first') this.fillNow(o.id, 0.5)
          if (!o.editable) throw new ApiError('Order is not editable', 422, 'order_not_editable')
          if (body?.legs) throw new ApiError('Replace takes no legs', 400, 'invalid_parameter')
          this.dryRun(acct, { ...body, legs: o.legs })
          const remaining = (o.legs as any[]).map((l: any) => ({ symbol: l.symbol, 'instrument-type': l['instrument-type'], quantity: l['remaining-quantity'] ?? l.quantity, action: l.action }))
          this.setStatus(o, 'Cancelled')
          // A replacement takes its original's place in a complex order, as tastytrade documents (PROTOCOL.md, "What an order does to a position").
          const { 'complex-order-id': cid, 'complex-order-tag': tag, 'trigger-id': trigger, 'oco-group': oco } = o
          const n = this.createOrder(acct, { ...body, legs: this.corrected(acct, { ...body, legs: remaining }).legs }, { 'replaces-order-id': o.id, ...(cid && { 'complex-order-id': cid, 'complex-order-tag': tag, 'trigger-id': trigger, 'oco-group': oco }) })
          for (const x of this.orders.values()) if (x['trigger-id'] === o.id) x['trigger-id'] = n.id
          if (this.orders.get(trigger)?.status === 'Live') this.setStatus(n, 'Contingent')
          if (n['order-type'] === 'Market') setTimeout(() => this.matching && this.matchOrders(), 150)
          if (fault === 'place-then-fail') throw new ApiError('Network error: socket hang up', 0, 'network', [], true)
          return r(n)
        }
      }
    }

    if (method === 'GET' && path === '/instruments/equities') {
      return r({
        items: arr('symbol').filter((s) => !isAdjustedRoot(s)).map((s) => {
          const u = this.market.equity(s.toUpperCase())
          return { symbol: u.symbol, 'streamer-symbol': u.streamer, description: u.description, 'instrument-type': 'Equity', 'tick-sizes': STOCK_TICKS, 'option-tick-sizes': OPTION_TICKS, 'is-index': u.symbol === 'SPX' }
        })
      })
    }
    if (method === 'GET' && path === '/instruments/futures') {
      const items = []
      for (const code of arr('product-code')) items.push(...this.market.futuresFor(code.toUpperCase()).map((f) => this.futureJson(f)))
      for (const sym of arr('symbol')) {
        const code = sym.replace(/^\//, '').replace(/[FGHJKMNQUVXZ]\d{1,2}$/, '')
        const f = this.market.futuresFor(code).find((x) => x.symbol === sym)
        if (f) items.push(this.futureJson(f))
      }
      return r({ items })
    }
    if (method === 'GET' && seg[1] === 'instruments' && seg[2] === 'future-options') {
      const sym = seg.slice(3).join('/')
      const s = this.foStreamer(sym)
      if (!s) throw new ApiError('Not found', 404)
      return r({ symbol: sym, 'streamer-symbol': s, 'underlying-symbol': `/${sym.slice(2).split(' ')[0]}`, 'notional-value': '50' })
    }
    if (method === 'GET' && path === '/instruments/cryptocurrencies') return r({ items: [] })
    if (method === 'GET' && seg[1] === 'option-chains') return r({ items: this.equityChain(seg[2].toUpperCase()) })
    if (method === 'GET' && path === '/market-metrics')
      return r({ items: this.marketMetrics(arr('symbols').flatMap((s) => s.split(',')).map((s) => s.trim().toUpperCase()).filter(Boolean)) })
    if (method === 'GET' && seg[1] === 'futures-option-chains') return r(this.futuresChain(seg[2].toUpperCase()))
    if (method === 'GET' && seg[1] === 'symbols' && seg[2] === 'search') {
      const needle = seg.slice(3).join('/').toUpperCase()
      const items = [...this.market.underlyings.values()]
        .filter((u) => u.kind === 'equity' && (u.symbol.startsWith(needle) || u.description.toUpperCase().includes(needle)))
        .slice(0, 10)
        .map((u) => ({ symbol: u.symbol, description: u.description }))
      for (const p of FUTURE_PRODUCTS) if (`/${p.code}`.startsWith(needle)) items.push({ symbol: `/${p.code}`, description: p.description })
      return r({ items })
    }
    if (method === 'GET' && path === '/watchlists')
      return r({
        items: [
          { name: 'Tech', 'watchlist-entries': ['AAPL', 'MSFT', 'NVDA', 'AMD', 'META', 'GOOGL', 'AMZN', 'NFLX'].map((s) => ({ symbol: s, 'instrument-type': 'Equity' })) },
          { name: 'Futures', 'watchlist-entries': ['/ES', '/NQ', '/RTY', '/CL', '/GC', '/ZB'].map((s) => ({ symbol: s, 'instrument-type': 'Future' })) }
        ]
      })

    throw new ApiError(`Mock: no route for ${method} ${path}`, 404, 'not_found')
  }
}

import { parseOcc, occToStreamer, buildOcc } from '@shared/symbols'
import { ApiError, type Query, type Transport } from '../api/http'
import { FUTURE_PRODUCTS, MockMarket, nextFridays, strikeStep } from './market'
import { MockStreamServer } from './server'

const ACCT = '5WT00001'

interface MockPos {
  symbol: string
  type: string
  underlying: string
  qty: number // signed
  avg: number
  mult: number
  close: number
  createdAt: string
}

const iso = () => new Date().toISOString()
const fx = (n: number) => String(Number(n.toFixed(6)))

/**
 * In-process emulation of the tastytrade REST API for the simulator.
 * Response bodies use the real dasherized shapes so the production mappers
 * are what parse them.
 */
export class MockTransport implements Transport {
  readonly market = new MockMarket()
  readonly server = new MockStreamServer(this.market)
  private cash = 100_000
  private positions = new Map<string, MockPos>()
  private orders = new Map<number, any>()
  private nextId = 1000
  private nextComplexId = 50
  private fillTimer: NodeJS.Timeout | null = null

  async start() {
    await this.server.start()
    // seed a few positions so every panel has something to show
    this.seedPosition('AAPL', 'Equity', 'AAPL', 100, 265, 1)
    this.seedPosition('SPY', 'Equity', 'SPY', -50, 690, 1)
    const fut = this.market.futuresFor('ES')[0]
    this.seedPosition(fut.symbol, 'Future', '/ES', 1, fut.product.price - 20, 50)
    const exp = nextFridays(4)[2]
    const strike = Math.round(this.market.equity('NVDA').price / 5) * 5
    this.seedPosition(buildOcc({ root: 'NVDA', expiration: exp, type: 'P', strike }), 'Equity Option', 'NVDA', -2, 4.1, 100)
    this.fillTimer = setInterval(() => this.matchOrders(), 400)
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

  private seedPosition(symbol: string, type: string, underlying: string, qty: number, avg: number, mult: number) {
    this.positions.set(symbol, { symbol, type, underlying, qty, avg, mult, close: avg, createdAt: iso() })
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

  private positionJson(p: MockPos) {
    return {
      'account-number': ACCT,
      symbol: p.symbol,
      'instrument-type': p.type,
      'underlying-symbol': p.underlying,
      quantity: fx(Math.abs(p.qty)),
      'quantity-direction': p.qty < 0 ? 'Short' : 'Long',
      'close-price': fx(p.close),
      'average-open-price': fx(p.avg),
      multiplier: p.mult,
      'realized-day-gain': '0',
      'realized-day-gain-effect': 'None',
      'created-at': p.createdAt,
      'updated-at': iso()
    }
  }

  private balancesJson() {
    let longV = 0
    let shortV = 0
    for (const p of this.positions.values()) {
      const q = this.quote(p.symbol, p.type)
      const v = (q?.mark ?? p.avg) * p.qty * p.mult
      if (p.type === 'Future') continue
      if (v >= 0) longV += v
      else shortV += -v
    }
    const netLiq = this.cash + longV - shortV
    const maint = (longV + shortV) * 0.3
    return {
      'account-number': ACCT,
      'cash-balance': fx(this.cash),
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

  private orderCost(body: any) {
    let cost = 0
    for (const l of body.legs ?? []) {
      const q = this.quote(l.symbol, l['instrument-type'])
      const mult = this.multOf(l.symbol, l['instrument-type'])
      const px = body.price !== undefined ? Number(body.price) : q?.mark ?? 0
      const sign = String(l.action).startsWith('Buy') ? 1 : -1
      cost += (body.legs.length > 1 ? 0 : sign) * px * Number(l.quantity) * mult
    }
    if (body.legs?.length > 1) cost = (body['price-effect'] === 'Credit' ? -1 : 1) * Number(body.price ?? 0) * Number(body.legs[0].quantity) * this.multOf(body.legs[0].symbol, body.legs[0]['instrument-type'])
    return cost
  }

  private multOf(symbol: string, type: string) {
    if (type === 'Equity Option') return 100
    if (type === 'Future') return this.market.future(symbol)?.multiplier ?? 1
    if (type === 'Future Option') return 50
    return 1
  }

  private validate(body: any): { code: string; message: string }[] {
    const errs: { code: string; message: string }[] = []
    if (!body?.legs?.length) errs.push({ code: 'missing_legs', message: 'Order must have at least one leg' })
    for (const l of body?.legs ?? []) {
      if (!this.quote(l.symbol, l['instrument-type'])) errs.push({ code: 'invalid_symbol', message: `Unknown symbol ${l.symbol}` })
      const pos = this.positions.get(l.symbol)?.qty ?? 0
      if (l.action === 'Sell to Close' && pos < Number(l.quantity)) errs.push({ code: 'invalid_position_effect', message: `Not enough long ${l.symbol} to close` })
      if (l.action === 'Buy to Close' && -pos < Number(l.quantity)) errs.push({ code: 'invalid_position_effect', message: `Not enough short ${l.symbol} to close` })
    }
    if ((body['order-type'] === 'Limit' || body['order-type'] === 'Stop Limit') && body.price === undefined)
      errs.push({ code: 'price_required', message: 'Limit orders require a price' })
    return errs
  }

  private dryRun(body: any) {
    const errors = this.validate(body)
    if (errors.length) throw new ApiError('Order failed preflight checks', 422, 'preflight_check_failure', errors)
    const cost = this.orderCost(body)
    const bp = Number(this.balancesJson()['derivative-buying-power'])
    const contracts = (body.legs ?? []).reduce((a: number, l: any) => a + (l['instrument-type'].includes('Option') ? Number(l.quantity) : 0), 0)
    const fees = contracts * 1.0 + 0.1
    const warnings = cost > bp ? [{ code: 'insufficient_bp', message: 'This order would exceed your buying power' }] : []
    return {
      data: {
        order: { ...body, status: 'Received', 'account-number': ACCT },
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

  private createOrder(body: any, extra: Record<string, unknown> = {}) {
    const id = this.nextId++
    const o = {
      id,
      'account-number': ACCT,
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
    this.push('Order', o)
    return o
  }

  private underlyingOf(l: any) {
    if (!l) return ''
    if (l['instrument-type'] === 'Equity Option') return parseOcc(l.symbol)?.root ?? l.symbol
    if (l['instrument-type'] === 'Future') return l.symbol.replace(/[FGHJKMNQUVXZ]\d$/, '')
    return l.symbol
  }

  private setStatus(o: any, status: string) {
    o.status = status
    o['updated-at'] = Date.now()
    o.cancellable = o.editable = status === 'Live' || status === 'Contingent'
    if (['Filled', 'Cancelled', 'Rejected', 'Expired'].includes(status)) o['terminal-at'] = iso()
    this.push('Order', o)
  }

  private matchOrders() {
    for (const o of this.orders.values()) {
      if (o.status !== 'Live') continue
      const legs = o.legs as any[]
      const quotes = legs.map((l) => this.quote(l.symbol, l['instrument-type']))
      if (quotes.some((q) => !q)) continue
      // natural price of the whole order (debit positive)
      let nat = 0
      for (let i = 0; i < legs.length; i++) {
        const buy = String(legs[i].action).startsWith('Buy')
        nat += buy ? quotes[i]!.ask : -quotes[i]!.bid
      }
      const type = o['order-type']
      const debit = legs.length === 1 ? String(legs[0].action).startsWith('Buy') : o['price-effect'] !== 'Credit'
      let fillable = false
      if (type === 'Market') fillable = true
      else if (type === 'Limit') {
        const p = Number(o.price)
        fillable = debit ? Math.abs(nat) <= p + 1e-9 : (legs.length === 1 ? -nat : -nat) >= p - 1e-9
      } else if (type === 'Stop' || type === 'Stop Limit') {
        const trig = Number(o['stop-trigger'])
        const last = quotes[0]!.mark
        fillable = debit ? last >= trig : last <= trig
      }
      if (fillable) this.fill(o, quotes as { bid: number; ask: number; mark: number }[])
    }
  }

  private fill(o: any, quotes: { bid: number; ask: number }[]) {
    const legs = o.legs as any[]
    legs.forEach((l, i) => {
      const buy = String(l.action).startsWith('Buy')
      const px = buy ? quotes[i].ask : quotes[i].bid
      const qty = Number(l.quantity)
      const mult = this.multOf(l.symbol, l['instrument-type'])
      l.fills = [{ 'fill-price': fx(px), quantity: l.quantity, 'filled-at': iso() }]
      l['remaining-quantity'] = '0'
      const signed = buy ? qty : -qty
      const p = this.positions.get(l.symbol)
      if (l['instrument-type'] !== 'Future') this.cash -= signed * px * mult
      if (!p) {
        this.positions.set(l.symbol, { symbol: l.symbol, type: l['instrument-type'], underlying: this.underlyingOf(l), qty: signed, avg: px, mult, close: px, createdAt: iso() })
      } else {
        const nq = p.qty + signed
        if (nq === 0) {
          if (l['instrument-type'] === 'Future') this.cash += (px - p.avg) * p.qty * mult
          this.positions.delete(l.symbol)
          this.push('CurrentPosition', { ...this.positionJson(p), quantity: '0' })
          return
        }
        if (Math.sign(nq) === Math.sign(p.qty) && Math.abs(nq) > Math.abs(p.qty)) p.avg = (p.avg * p.qty + px * signed) / nq
        else if (Math.sign(nq) !== Math.sign(p.qty)) p.avg = px
        p.qty = nq
      }
      this.push('CurrentPosition', this.positionJson(this.positions.get(l.symbol)!))
    })
    this.setStatus(o, 'Filled')
    this.push('AccountBalance', this.balancesJson())
    // trigger contingent children of a filled OTO/OTOCO trigger
    for (const child of this.orders.values()) if (child['trigger-id'] === o.id && child.status === 'Contingent') this.setStatus(child, 'Live')
    // OCO: cancel siblings
    if (o['oco-group']) for (const sib of this.orders.values()) if (sib !== o && sib['oco-group'] === o['oco-group'] && (sib.status === 'Live' || sib.status === 'Contingent')) this.setStatus(sib, 'Cancelled')
  }

  // ------------------------------------------------------------ chains

  private equityChain(symbol: string) {
    const u = this.market.equity(symbol)
    const step = strikeStep(u.price)
    const center = Math.round(u.price / step) * step
    const root = symbol === 'SPX' ? 'SPXW' : symbol
    const exps = nextFridays(10)
    return {
      'underlying-symbol': symbol,
      'root-symbol': root,
      'option-chain-type': 'Standard',
      'shares-per-contract': 100,
      expirations: exps.map((d) => ({
        'expiration-type': 'Weekly',
        'expiration-date': d,
        'days-to-expiration': Math.max(0, Math.round((Date.parse(d) - Date.now()) / 86400_000)),
        'settlement-type': 'PM',
        strikes: Array.from({ length: 61 }, (_, i) => {
          const k = Number((center + (i - 30) * step).toFixed(2))
          const call = buildOcc({ root, expiration: d, type: 'C', strike: k })
          const put = buildOcc({ root, expiration: d, type: 'P', strike: k })
          return { 'strike-price': fx(k), call, 'call-streamer-symbol': occToStreamer(call), put, 'put-streamer-symbol': occToStreamer(put) }
        }).filter((s) => Number(s['strike-price']) > 0)
      }))
    }
  }

  private futuresChain(code: string) {
    const futs = this.market.futuresFor(code)
    if (!futs.length) throw new ApiError('Not found', 404)
    const optionChains = futs.slice(0, 2).map((f) => {
      const u = this.market.future(f.symbol)!
      const step = strikeStep(u.price)
      const center = Math.round(u.price / step) * step
      const exps = nextFridays(6).filter((d) => d <= f.exp)
      return {
        'underlying-symbol': f.symbol,
        'root-symbol': `/${code}`,
        'exercise-style': 'American',
        expirations: exps.map((d) => {
          const ymd = d.slice(2).replaceAll('-', '')
          return {
            'underlying-symbol': f.symbol,
            'root-symbol': `/${code}`,
            'option-root-symbol': `${code}W`,
            'expiration-date': d,
            'days-to-expiration': Math.max(0, Math.round((Date.parse(d) - Date.now()) / 86400_000)),
            'expiration-type': 'Weekly',
            'settlement-type': 'PM',
            strikes: Array.from({ length: 41 }, (_, i) => {
              const k = Number((center + (i - 20) * step).toFixed(2))
              const call = `.${f.symbol} ${code}W ${ymd}C${k}`
              const put = `.${f.symbol} ${code}W ${ymd}P${k}`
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
    return { futures: futs.map((f) => ({ symbol: f.symbol, 'expiration-date': f.exp, 'active-month': f.active })), 'option-chains': optionChains }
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
      return r({ items: [{ account: { 'account-number': ACCT, nickname: 'Simulator', 'account-type-name': 'Individual', 'margin-or-cash': 'Margin' }, 'authority-level': 'owner' }] })
    if (method === 'GET' && path === '/api-quote-tokens')
      return r({ token: 'mock', 'dxlink-url': `ws://127.0.0.1:${this.server.port}/dxlink`, level: 'simulated' })

    if (seg[1] === 'accounts') {
      const tail = seg.slice(3).join('/')
      if (method === 'GET' && tail === 'balances') return r(this.balancesJson())
      if (method === 'GET' && tail === 'positions') return r({ items: [...this.positions.values()].map((p) => this.positionJson(p)) })
      if (method === 'GET' && (tail === 'orders/live' || tail === 'orders')) return r({ items: [...this.orders.values()].reverse() })
      if (method === 'POST' && tail === 'orders/dry-run') return r(this.dryRun(body).data)
      if (method === 'POST' && tail === 'orders') {
        this.dryRun(body)
        const o = this.createOrder(body)
        if (o['order-type'] === 'Market') setTimeout(() => this.matchOrders(), 150)
        return r({ order: o, warnings: [] })
      }
      if (method === 'POST' && (tail === 'complex-orders/dry-run' || tail === 'complex-orders')) {
        const res = this.dryRun(body['trigger-order'])
        if (tail.endsWith('dry-run')) return r({ ...res.data, 'complex-order': body })
        const cid = this.nextComplexId++
        const trig = this.createOrder(body['trigger-order'], { 'complex-order-id': cid, 'complex-order-tag': `${body.type}::trigger-order` })
        const group = `oco-${cid}`
        const kids = (body.orders ?? []).map((ob: any) => {
          const k = this.createOrder(ob, { 'complex-order-id': cid, 'complex-order-tag': `${body.type}::order`, 'trigger-id': trig.id, 'oco-group': body.orders.length > 1 ? group : undefined })
          this.setStatus(k, 'Contingent')
          return k
        })
        return r({ 'complex-order': { id: cid, type: body.type, 'trigger-order': trig, orders: kids } })
      }
      if (method === 'DELETE' && seg[3] === 'complex-orders') {
        for (const o of this.orders.values()) if (String(o['complex-order-id']) === seg[4] && (o.status === 'Live' || o.status === 'Contingent')) this.setStatus(o, 'Cancelled')
        return r({})
      }
      if (seg[3] === 'orders' && seg[4]) {
        const o = this.orders.get(Number(seg[4]))
        if (!o) throw new ApiError('Order not found', 404, 'not_found')
        if (method === 'DELETE') {
          if (!o.cancellable) throw new ApiError('Order is not cancellable', 422, 'order_not_cancellable')
          this.setStatus(o, 'Cancelled')
          return r(o)
        }
        if (method === 'PUT') {
          if (!o.editable) throw new ApiError('Order is not editable', 422, 'order_not_editable')
          this.dryRun({ ...body, legs: o.legs })
          this.setStatus(o, 'Cancelled')
          return r(this.createOrder({ ...body, legs: o.legs.map((l: any) => ({ symbol: l.symbol, 'instrument-type': l['instrument-type'], quantity: l.quantity, action: l.action })) }))
        }
      }
    }

    if (method === 'GET' && path === '/instruments/equities') {
      return r({
        items: arr('symbol').map((s) => {
          const u = this.market.equity(s.toUpperCase())
          return { symbol: u.symbol, 'streamer-symbol': u.streamer, description: u.description, 'instrument-type': 'Equity' }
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
    if (method === 'GET' && seg[1] === 'option-chains') return r({ items: [this.equityChain(seg[2].toUpperCase())] })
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

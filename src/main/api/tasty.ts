import type {
  Account,
  Balances,
  ChainExpiration,
  InstrumentType,
  OptionChain,
  Order,
  OrderLeg,
  Position,
  Watchlist
} from '@shared/types'
import { parseTickSizes } from '@shared/orders'
import type { Transport } from './http'

const n = (v: unknown): number => {
  if (v === null || v === undefined || v === '') return 0
  const x = typeof v === 'number' ? v : Number(v)
  return Number.isFinite(x) ? x : 0
}
const opt = (v: unknown): number | undefined => {
  if (v === null || v === undefined || v === '') return undefined
  const x = Number(v)
  return Number.isFinite(x) ? x : undefined
}
const enc = encodeURIComponent

// ----------------------------------------------------------------- mappers

export function mapBalances(d: any): Balances {
  return {
    netLiq: n(d['net-liquidating-value']),
    cash: n(d['cash-balance']),
    equityBp: n(d['equity-buying-power']),
    derivativeBp: n(d['derivative-buying-power']),
    dayTradingBp: n(d['day-trading-buying-power']),
    maintenanceReq: n(d['maintenance-requirement']),
    maintenanceExcess: n(d['maintenance-excess']),
    pendingCash: n(d['pending-cash']) * (d['pending-cash-effect'] === 'Debit' ? -1 : 1),
    updatedAt: d['updated-at']
  }
}

export function mapPosition(d: any): Position {
  const qty = n(d.quantity) * (d['quantity-direction'] === 'Short' ? -1 : 1)
  return {
    key: `${d['account-number']}|${d.symbol}`,
    accountNumber: d['account-number'],
    symbol: d.symbol,
    instrumentType: d['instrument-type'],
    underlying: d['underlying-symbol'] ?? d.symbol,
    quantity: qty,
    averageOpenPrice: n(d['average-open-price']),
    closePrice: n(d['close-price']),
    multiplier: n(d.multiplier) || 1,
    realizedDayGain: n(d['realized-day-gain']) * (d['realized-day-gain-effect'] === 'Debit' ? -1 : 1),
    createdAt: d['created-at']
  }
}

function mapLeg(l: any): OrderLeg {
  return {
    instrumentType: l['instrument-type'],
    symbol: l.symbol,
    quantity: n(l.quantity),
    action: l.action,
    remainingQuantity: opt(l['remaining-quantity']),
    fills: Array.isArray(l.fills)
      ? l.fills.map((f: any) => ({ price: n(f['fill-price']), quantity: n(f.quantity), time: f['filled-at'] }))
      : []
  }
}

export function mapOrder(d: any): Order {
  return {
    id: String(d.id),
    accountNumber: d['account-number'],
    status: d.status,
    orderType: d['order-type'],
    timeInForce: d['time-in-force'],
    price: opt(d.price),
    priceEffect: d['price-effect'],
    stopTrigger: opt(d['stop-trigger']),
    gtcDate: d['gtc-date'],
    underlying: d['underlying-symbol'] ?? d.legs?.[0]?.symbol ?? '',
    legs: (d.legs ?? []).map(mapLeg),
    cancellable: !!d.cancellable,
    editable: !!d.editable,
    complexOrderId: d['complex-order-id'] !== undefined && d['complex-order-id'] !== null ? String(d['complex-order-id']) : undefined,
    complexOrderTag: d['complex-order-tag'],
    externalIdentifier: d['external-identifier'],
    receivedAt: d['received-at'],
    updatedAt: opt(d['updated-at']) ?? (d['updated-at'] ? Date.parse(d['updated-at']) : undefined),
    terminalAt: d['terminal-at'],
    rejectReason: d['reject-reason']
  }
}

function mapExpirations(raw: any[], extra?: (e: any) => Partial<ChainExpiration>): ChainExpiration[] {
  return (raw ?? [])
    .map((e: any) => ({
      date: e['expiration-date'],
      dte: n(e['days-to-expiration']),
      type: e['expiration-type'] ?? '',
      settlement: e['settlement-type'],
      ...(extra ? extra(e) : {}),
      strikes: (e.strikes ?? [])
        .map((s: any) => ({
          strike: n(s['strike-price']),
          call: s.call,
          callStreamer: s['call-streamer-symbol'],
          put: s.put,
          putStreamer: s['put-streamer-symbol']
        }))
        .sort((a: { strike: number }, b: { strike: number }) => a.strike - b.strike)
    }))
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
}

/**
 * Dollars per point of futures-option premium. tastytrade's `notional-value`
 * is in display units (0.5 for /ES with display-factor 0.01), so prefer the
 * underlying future's notional multiplier and only fall back to the ratio.
 */
export function futureOptionMultiplier(opt: any, future?: any): number | undefined {
  const nm = Number(future?.['notional-multiplier'])
  if (nm > 0) return nm
  const nv = Number(opt?.['notional-value'])
  const df = Number(opt?.['display-factor'])
  if (nv > 0 && df > 0) return Math.round((nv / df) * 1e6) / 1e6
  return undefined
}

// ----------------------------------------------------------------- service

export class TastyApi {
  constructor(readonly t: Transport) {}

  async accounts(): Promise<Account[]> {
    const r = await this.t.request('GET', '/customers/me/accounts')
    return (r.data?.items ?? [])
      .map((i: any) => i.account)
      .filter((a: any) => a && !a['is-closed'])
      .map((a: any) => ({
        accountNumber: a['account-number'],
        nickname: a.nickname,
        accountType: a['account-type-name'],
        marginOrCash: a['margin-or-cash']
      }))
  }

  async balances(acct: string): Promise<Balances> {
    const r = await this.t.request('GET', `/accounts/${enc(acct)}/balances`)
    return mapBalances(r.data)
  }

  async positions(acct: string): Promise<Position[]> {
    const r = await this.t.request('GET', `/accounts/${enc(acct)}/positions`)
    return (r.data?.items ?? []).map(mapPosition).filter((p: Position) => p.quantity !== 0)
  }

  async liveOrders(acct: string): Promise<Order[]> {
    const r = await this.t.request('GET', `/accounts/${enc(acct)}/orders/live`, { query: { 'per-page': 200 } })
    return (r.data?.items ?? []).map(mapOrder)
  }

  /** Orders since a date (US/Eastern yyyy-mm-dd). Used to verify uncertain submissions. */
  async ordersSince(acct: string, startDate: string): Promise<Order[]> {
    const r = await this.t.request('GET', `/accounts/${enc(acct)}/orders`, {
      query: { 'start-date': startDate, 'per-page': 200, sort: 'Desc' }
    })
    return (r.data?.items ?? []).map(mapOrder)
  }

  dryRun(acct: string, body: unknown) {
    return this.t.request('POST', `/accounts/${enc(acct)}/orders/dry-run`, { body })
  }
  submit(acct: string, body: unknown) {
    return this.t.request('POST', `/accounts/${enc(acct)}/orders`, { body })
  }
  dryRunComplex(acct: string, body: unknown) {
    return this.t.request('POST', `/accounts/${enc(acct)}/complex-orders/dry-run`, { body })
  }
  submitComplex(acct: string, body: unknown) {
    return this.t.request('POST', `/accounts/${enc(acct)}/complex-orders`, { body })
  }
  cancel(acct: string, id: string) {
    return this.t.request('DELETE', `/accounts/${enc(acct)}/orders/${enc(id)}`)
  }
  cancelComplex(acct: string, id: string) {
    return this.t.request('DELETE', `/accounts/${enc(acct)}/complex-orders/${enc(id)}`)
  }
  replace(acct: string, id: string, body: unknown) {
    return this.t.request('PUT', `/accounts/${enc(acct)}/orders/${enc(id)}`, { body })
  }

  async quoteToken(): Promise<{ token: string; url: string; level: string }> {
    const r = await this.t.request('GET', '/api-quote-tokens')
    return { token: r.data.token, url: r.data['dxlink-url'], level: r.data.level }
  }

  async equities(symbols: string[]) {
    const r = await this.t.request('GET', '/instruments/equities', { query: { symbol: symbols } })
    return (r.data?.items ?? []) as any[]
  }

  async futures(query: { symbol?: string[]; 'product-code'?: string[] }) {
    const r = await this.t.request('GET', '/instruments/futures', { query })
    return (r.data?.items ?? []) as any[]
  }

  async futureOption(symbol: string) {
    const r = await this.t.request('GET', `/instruments/future-options/${enc(symbol)}`)
    return r.data as any
  }

  async cryptos(symbols: string[]) {
    const r = await this.t.request('GET', '/instruments/cryptocurrencies', { query: { symbol: symbols } })
    return (r.data?.items ?? []) as any[]
  }

  async search(q: string): Promise<{ symbol: string; description: string }[]> {
    const r = await this.t.request('GET', `/symbols/search/${enc(q)}`)
    return (r.data?.items ?? []).map((i: any) => ({ symbol: i.symbol, description: i.description ?? '' }))
  }

  async equityChain(symbol: string): Promise<OptionChain> {
    const r = await this.t.request('GET', `/option-chains/${enc(symbol)}/nested`)
    const items: any[] = r.data?.items ?? []
    // Prefer the standard chain; merge others (e.g. SPXW alongside SPX) into one view.
    const expirations: ChainExpiration[] = []
    let shares = 100
    let tickSizes = parseTickSizes(items[0]?.['tick-sizes'])
    for (const it of items) {
      if (it['option-chain-type'] === 'Standard') {
        shares = n(it['shares-per-contract']) || 100
        tickSizes = parseTickSizes(it['tick-sizes']) ?? tickSizes
      }
      expirations.push(...mapExpirations(it.expirations, () => ({ root: it['root-symbol'] })))
    }
    expirations.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : (a.root ?? '').localeCompare(b.root ?? '')))
    return { underlying: symbol, instrumentType: 'Equity Option', sharesPerContract: shares, tickSizes, expirations }
  }

  async futuresChain(product: string): Promise<OptionChain> {
    const code = product.replace(/^\//, '')
    const r = await this.t.request('GET', `/futures-option-chains/${enc(code)}/nested`)
    const futuresBySymbol = new Map<string, any>()
    for (const f of r.data?.futures ?? []) futuresBySymbol.set(f.symbol, f)
    const expirations: ChainExpiration[] = []
    for (const chain of r.data?.['option-chains'] ?? []) {
      expirations.push(
        ...mapExpirations(chain.expirations, (e) => {
          const fut = futuresBySymbol.get(e['underlying-symbol'])
          return {
            underlying: e['underlying-symbol'],
            underlyingStreamer: fut?.['streamer-symbol'],
            root: e['option-root-symbol'] ?? chain['root-symbol'],
            tickSizes: parseTickSizes(e['tick-sizes']),
            multiplier: futureOptionMultiplier(e, fut)
          }
        })
      )
    }
    expirations.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
    return { underlying: `/${code}`, instrumentType: 'Future Option', sharesPerContract: 1, expirations }
  }

  async watchlists(): Promise<Watchlist[]> {
    const r = await this.t.request('GET', '/watchlists')
    return (r.data?.items ?? []).map((w: any) => ({
      name: w.name,
      items: (w['watchlist-entries'] ?? []).map((e: any) => ({
        symbol: e.symbol,
        instrumentType: (e['instrument-type'] ?? 'Equity') as InstrumentType,
        streamerSymbol: ''
      }))
    }))
  }
}

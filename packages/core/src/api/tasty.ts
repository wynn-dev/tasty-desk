import type {
  Account,
  Balances,
  ChainExpiration,
  InstrumentType,
  LegAction,
  OptionChain,
  Order,
  OrderLeg,
  Position,
  Watchlist
} from '../types'
import { holdSecret } from '../blank'
import { parseTickSizes } from '../orders'
import { mapMarketMetricsResponse } from '../options/metrics'
import type { MarketMetrics } from '../types'
import type { Transport } from './http'
import { spell } from '../symbols'
import { readNumber, UNREAD } from '../unread'

const n = (v: unknown): number => {
  if (v === null || v === undefined || v === '') return 0
  const x = typeof v === 'number' ? v : Number(v)
  return Number.isFinite(x) ? x : 0
}
const enc = encodeURIComponent

// ----------------------------------------------------------------- mappers

export function mapBalances(d: any): Balances {
  const pending = readNumber(d['pending-cash'])
  return {
    netLiq: readNumber(d['net-liquidating-value']),
    cash: readNumber(d['cash-balance']),
    equityBp: readNumber(d['equity-buying-power']),
    derivativeBp: readNumber(d['derivative-buying-power']),
    dayTradingBp: readNumber(d['day-trading-buying-power']),
    maintenanceReq: readNumber(d['maintenance-requirement']),
    maintenanceExcess: readNumber(d['maintenance-excess']),
    pendingCash: pending && d['pending-cash-effect'] === 'Debit' ? -pending : pending,
    updatedAt: d['updated-at']
  }
}

const text = (v: unknown): v is string => typeof v === 'string' && v.trim() !== ''
/** ms epoch of an `updated-at`, a number or a date; undefined when it is neither */
const time = (v: unknown): number | undefined => readNumber(v) ?? (text(v) && Number.isFinite(Date.parse(v)) ? Date.parse(v) : undefined)

export function mapPosition(d: any): Position {
  const size = readNumber(d.quantity)
  const direction = d['quantity-direction']
  const unread = [
    ...(text(d.symbol) ? [] : ['symbol']),
    ...(size === undefined || size < 0 ? ['quantity'] : []),
    // Nothing held has no direction.
    ...(size === 0 || direction === 'Long' || direction === 'Short' ? [] : ['quantity-direction'])
  ]
  const qty = unread.length ? 0 : size! * (direction === 'Short' ? -1 : 1)
  const symbol = spell(d.symbol)
  const multiplier = readNumber(d.multiplier)
  const unit = d['instrument-type'] === 'Equity' || d['instrument-type'] === 'Cryptocurrency'
  const gain = readNumber(d['realized-day-gain'])
  const effect = d['realized-day-gain-effect']
  const gainDate = d['realized-day-gain-date'] ?? ''
  return {
    key: `${d['account-number']}|${symbol}`,
    accountNumber: d['account-number'],
    symbol,
    instrumentType: d['instrument-type'],
    underlying: d['underlying-symbol'] ?? symbol,
    quantity: qty,
    averageOpenPrice: readNumber(d['average-open-price']),
    closePrice: readNumber(d['close-price']),
    multiplier: multiplier !== undefined && multiplier > 0 ? multiplier : unit ? 1 : undefined,
    realizedDayGain: gain === undefined || gain === 0 ? gain : effect === 'Debit' ? -gain : effect === 'Credit' ? gain : undefined,
    realizedDayGainDate: gainDate === '' ? undefined : String(gainDate),
    // Documented as the "cost basis for the unrealized day gain". Inferred from its samples, not documented:
    // held overnight it is yesterday's close, bought today the price paid, and added to today a blend of the two.
    dayOpenPrice: readNumber(d['average-daily-market-close-price']),
    createdAt: d['created-at'],
    updatedAt: time(d['updated-at']),
    ...(unread.length ? { [UNREAD]: unread } : {})
  }
}

/** The positions in a list: closed ones (0) are left out, one that can't be read is not. */
export const mapPositions = (items: any[]): Position[] => items.map(mapPosition).filter((p) => p.quantity !== 0 || p[UNREAD])

const ACTIONS: ReadonlySet<unknown> = new Set<LegAction>(['Buy to Open', 'Buy to Close', 'Sell to Open', 'Sell to Close', 'Buy', 'Sell'])

/** What an order or a leg says. Tastytrade may leave a field out or send null: the same. */
const said = (d: any): any => (d && typeof d === 'object' ? Object.fromEntries(Object.entries(d).filter(([, v]) => v !== null)) : {})

/** `cannot`: is told what can't be read. A remaining quantity or fills left out are not known, which is no such value. */
function mapLeg(leg: any, notional: boolean, cannot: (field: string) => void): OrderLeg {
  const l = said(leg)
  const size = (field: string, v: unknown) => {
    const x = readNumber(v)
    if (x !== undefined && x >= 0) return x
    cannot(field)
    return undefined
  }
  const action = ACTIONS.has(l.action) ? l.action : undefined
  if (!text(l.symbol) || !action) cannot('legs')
  if (!text(l['instrument-type'])) cannot('instrument-type')
  if (l.fills !== undefined && !Array.isArray(l.fills)) cannot('fills')
  return {
    // The leg record uses an empty string for a type that was never read.
    instrumentType: text(l['instrument-type']) ? l['instrument-type'] as InstrumentType : '',
    symbol: text(l.symbol) ? spell(l.symbol) : undefined,
    // An order for an amount of money may name no quantity.
    quantity: (notional && l.quantity === undefined ? undefined : size('quantity', l.quantity)) ?? 0,
    action,
    ...(!action && text(l.action) && { unrecognizedAction: l.action }),
    remainingQuantity: l['remaining-quantity'] === undefined ? undefined : size('remaining-quantity', l['remaining-quantity']),
    fills: Array.isArray(l.fills) ? l.fills.map((f: any) => ({ price: readNumber(f?.['fill-price']), quantity: size('fills', f?.quantity) ?? 0, time: f?.['filled-at'] })) : []
  }
}

export function mapOrder(order: any): Order {
  if (!order || typeof order !== 'object') throw new Error('Order payload is not an object')
  const d = said(order)
  const unread = new Set<string>()
  const cannot = (field: string) => void unread.add(field)
  const words = (field: string) => (text(d[field]) ? d[field] : undefined)
  const id = (field: string) => (typeof d[field] === 'number' ? String(d[field]) : words(field))
  const type = words('order-type')
  // Orders of another type have no such price.
  const price = (field: string, needed: boolean) => {
    const x = readNumber(d[field])
    if (x === undefined && (needed || ![undefined, ''].includes(d[field]))) cannot(field)
    return x
  }
  for (const field of ['status', 'order-type', 'time-in-force']) if (!text(d[field])) cannot(field)
  // Left out means no.
  for (const field of ['cancellable', 'editable']) if (typeof (d[field] ?? false) !== 'boolean') cannot(field)
  // Every order has a leg.
  const legs: any[] = Array.isArray(d.legs) ? d.legs : []
  if (!legs.length) cannot('legs')
  const limit = price('price', type === 'Limit' || type === 'Stop Limit')
  const effect = d['price-effect']
  const priceEffect = effect === 'Debit' || effect === 'Credit' ? effect : undefined
  if (limit && !priceEffect) cannot('price-effect')
  return {
    id: String(d.id),
    accountNumber: d['account-number'],
    status: words('status') as Order['status'],
    orderType: type,
    timeInForce: words('time-in-force'),
    price: limit,
    priceEffect,
    stopTrigger: price('stop-trigger', type === 'Stop' || type === 'Stop Limit'),
    gtcDate: words('gtc-date'),
    underlying: words('underlying-symbol') ?? (text(legs[0]?.symbol) ? legs[0].symbol : ''),
    legs: legs.map((l) => mapLeg(l, type === 'Notional Market', cannot)),
    cancellable: d.cancellable === true,
    ...(typeof d.cancellable === 'boolean' && { cancelSaid: { can: d.cancellable, status: words('status'), at: time(d['updated-at']) } }),
    editable: d.editable === true,
    complexOrderId: id('complex-order-id'),
    complexOrderTag: words('complex-order-tag'),
    replacesOrderId: id('replaces-order-id'),
    externalIdentifier: words('external-identifier'),
    receivedAt: words('received-at'),
    updatedAt: time(d['updated-at']),
    terminalAt: words('terminal-at'),
    rejectReason: words('reject-reason'),
    ...(unread.size ? { [UNREAD]: [...unread] } : {})
  }
}

/**
 * An order read back for `acct` (and, for a single read, exactly order `id`).
 * tastytrade names the account and id on every order; one that names others,
 * or none, is not the order asked for. It throws, so it never reaches a
 * review or counts as evidence (S7).
 */
function ownOrder(d: any, acct: string, id?: string): Order {
  if (!d || typeof d !== 'object' || d.id === undefined || d.id === null || d.id === '') throw new Error('Malformed order response (no order id)')
  if (id !== undefined && String(d.id) !== id) throw new Error(`tastytrade answered with order ${d.id}, not ${id}`)
  if (d['account-number'] !== acct) throw new Error(`tastytrade answered with order ${d.id} of account ${d['account-number'] ?? '(none)'}, not ${acct}`)
  return mapOrder(d)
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
  if (future && opt?.['underlying-symbol'] && future.symbol !== opt['underlying-symbol']) return undefined
  if (future?.['notional-multiplier'] != null) {
    const nm = readNumber(future['notional-multiplier'])
    return nm !== undefined && nm > 0 ? nm : undefined
  }
  const nv = readNumber(opt?.['notional-value'])
  const df = readNumber(opt?.['display-factor'])
  if (nv !== undefined && nv > 0 && df !== undefined && df > 0) return Math.round((nv / df) * 1e6) / 1e6
  return undefined
}

/** Authority levels that may trade. Anything else (or none) is read-only for us. */
const TRADING_AUTHORITY = new Set(['owner', 'trading', 'trade', 'full', 'trade-only', 'trading-authority'])

export function canTradeAuthority(level: string | undefined): boolean {
  return !!level && TRADING_AUTHORITY.has(level.toLowerCase())
}

export function mapAccountItem(i: any): Account | undefined {
  const a = i?.account
  if (!a || a['is-closed'] || typeof a['account-number'] !== 'string') return undefined
  const authorityLevel = typeof i['authority-level'] === 'string' ? i['authority-level'] : undefined
  return {
    accountNumber: a['account-number'],
    nickname: a.nickname,
    accountType: a['account-type-name'],
    marginOrCash: a['margin-or-cash'],
    authorityLevel,
    canTrade: canTradeAuthority(authorityLevel)
  }
}

/** One page of a paginated list: items plus whether this was the last page. */
export interface Page<T> {
  items: T[]
  /** total pages per the response, when it says */
  totalPages?: number
}

export interface ScanResult {
  orders: Order[]
  /** every page was fetched; only then is absence meaningful */
  complete: boolean
  error?: string
}

export const MAX_PER_PAGE = 200
const MAX_PAGES = 50

// ----------------------------------------------------------------- service

export class TastyApi {
  constructor(readonly t: Transport, private onLiveRead?: (acct: string) => (complete: boolean) => void) {}

  async accounts(): Promise<Account[]> {
    const r = await this.t.request('GET', '/customers/me/accounts')
    const items = r?.data?.items
    if (!Array.isArray(items)) throw new Error('Malformed accounts response')
    return items.map(mapAccountItem).filter((a): a is Account => !!a)
  }

  async balances(acct: string): Promise<Balances> {
    const r = await this.t.request('GET', `/accounts/${enc(acct)}/balances`)
    if (!r?.data || typeof r.data !== 'object') throw new Error('Malformed balances response')
    return mapBalances(r.data)
  }

  async positions(acct: string): Promise<Position[]> {
    const r = await this.t.request('GET', `/accounts/${enc(acct)}/positions`)
    if (!Array.isArray(r?.data?.items)) throw new Error('Malformed positions response')
    return mapPositions(r.data.items)
  }

  /** The positions closed today, for what they realized. Display only: no decision to send may use this read. */
  async closedPositions(acct: string): Promise<Position[]> {
    const r = await this.t.request('GET', `/accounts/${enc(acct)}/positions`, { query: { 'include-closed-positions': true } })
    if (!Array.isArray(r?.data?.items)) throw new Error('Malformed positions response')
    const closed = (r.data.items as any[]).map(mapPosition).filter((p) => p.quantity === 0)
    if (closed.some((p) => p.accountNumber !== acct)) throw new Error('positions of another account')
    return closed
  }

  /**
   * Every page of an order list. tastytrade paginates with a zero-based
   * `page-offset` and `per-page` (max 200) and reports `pagination` at the
   * top level. A list is `complete` only when we saw every page; a missing
   * page or a full page with no pagination info is NOT evidence of absence.
   * An order of another account, or with no account or id, is never returned
   * and makes the list incomplete.
   */
  async orderPages(acct: string, list: 'orders' | 'orders/live', query: Record<string, string | number> = {}): Promise<ScanResult> {
    const done = list === 'orders/live' ? this.onLiveRead?.(acct) : undefined
    let result: ScanResult | undefined
    try {
      result = await this.pages(acct, list, query)
      return result
    } finally {
      done?.(result?.complete ?? false)
    }
  }

  private async pages(acct: string, list: string, query: Record<string, string | number>): Promise<ScanResult> {
    const path = `/accounts/${enc(acct)}/${list}`
    const orders: Order[] = []
    const seen = new Set<string>()
    let total: number | undefined
    let pages: number | undefined
    const incomplete = (error: string): ScanResult => ({ orders, complete: false, error })
    const num = (v: unknown) => (v === undefined || v === null || v === '' ? undefined : Number.isFinite(Number(v)) ? Number(v) : undefined)
    for (let page = 0; page < MAX_PAGES; page++) {
      let r: any
      try {
        r = await this.t.request('GET', path, { query: { ...query, 'per-page': MAX_PER_PAGE, 'page-offset': page } })
      } catch (e) {
        return incomplete((e as Error).message)
      }
      const items = r?.data?.items
      if (!Array.isArray(items)) return incomplete('Malformed order list')
      // The page must be the one asked for, and agree with the pages before (M3).
      const pg = r?.pagination
      const offset = num(pg?.['page-offset'])
      const per = num(pg?.['per-page'])
      const itemOffset = num(pg?.['item-offset'])
      const totalItems = num(pg?.['total-items'])
      const totalPages = num(pg?.['total-pages'])
      if (offset !== undefined && offset !== page) return incomplete(`Asked for page ${page}, got page ${offset}`)
      if (itemOffset !== undefined && per !== undefined && itemOffset !== page * per) return incomplete(`Page ${page} starts at item ${itemOffset}, not ${page * per}`)
      if (totalItems !== undefined) {
        if (total !== undefined && totalItems !== total) return incomplete('The list changed while it was paged (total items)')
        total = totalItems
      }
      if (totalPages !== undefined) {
        if (pages !== undefined && totalPages !== pages) return incomplete('The list changed while it was paged (total pages)')
        pages = totalPages
      }
      for (const raw of items) {
        let o: Order
        try {
          o = ownOrder(raw, acct)
        } catch (e) {
          return incomplete(`Bad order in list: ${(e as Error).message}`)
        }
        if (seen.has(o.id)) return incomplete(`Order ${o.id} appeared on two pages`)
        seen.add(o.id)
        orders.push(o)
      }
      const last = (): ScanResult => (total !== undefined && orders.length !== total ? incomplete(`Expected ${total} orders, got ${orders.length}`) : { orders, complete: true })
      if (pages !== undefined) {
        if (page + 1 >= pages) return last()
        if (!items.length) return incomplete('Empty page before the last page')
        continue
      }
      // No pagination info: a short page is the last one; a full one is ambiguous.
      if (items.length < MAX_PER_PAGE) return last()
    }
    return incomplete(`More than ${MAX_PAGES} pages`)
  }

  /** Live orders (all pages). Throws when the list is incomplete. */
  async liveOrders(acct: string): Promise<ScanResult> {
    const r = await this.orderPages(acct, 'orders/live')
    if (!r.complete) throw new Error(`Live orders incomplete: ${r.error ?? 'unknown'}`)
    return r
  }

  /** Orders since a date (US/Eastern yyyy-mm-dd), all pages. */
  ordersSince(acct: string, startDate: string): Promise<ScanResult> {
    return this.orderPages(acct, 'orders', { 'start-date': startDate, sort: 'Desc' })
  }

  /** One order. Throws unless the answer is this order of this account. */
  async order(acct: string, id: string): Promise<Order> {
    const r = await this.t.request('GET', `/accounts/${enc(acct)}/orders/${enc(id)}`)
    return ownOrder(r?.data, acct, id)
  }

  /**
   * A complex order (OTO/OTOCO/OCO) with its trigger and child orders. Throws
   * unless the group and every member are the ones asked for.
   */
  async complexOrder(acct: string, id: string): Promise<{ id: string; type?: string; orders: Order[] }> {
    const r = await this.t.request('GET', `/accounts/${enc(acct)}/complex-orders/${enc(id)}`)
    const d = r?.data
    if (!d || typeof d !== 'object' || !Array.isArray(d.orders)) throw new Error('Malformed complex order response')
    if (String(d.id) !== id) throw new Error(`tastytrade answered with complex order ${d.id ?? '(none)'}, not ${id}`)
    // The group's own account and the members' group id may be left out: the
    // members name their account, and are nested in the group.
    const other = d['account-number'] ?? acct
    if (other !== acct) throw new Error(`tastytrade answered with a complex order of account ${other}, not ${acct}`)
    const orders = [...(d['trigger-order'] ? [d['trigger-order']] : []), ...d.orders].map((raw) => {
      const o = ownOrder(raw, acct)
      if (o.complexOrderId !== undefined && o.complexOrderId !== id) throw new Error(`tastytrade answered with order ${o.id} of complex order ${o.complexOrderId}, not ${id}`)
      return { ...o, complexOrderId: id }
    })
    return { id, type: d.type, orders }
  }

  dryRun(acct: string, body: unknown) {
    return this.t.request('POST', `/accounts/${enc(acct)}/orders/dry-run`, { body })
  }
  // Mutations: `prepared` = the token was made ready before the dispatch claim (see Transport).
  submit(acct: string, body: unknown, prepared = false) {
    return this.t.request('POST', `/accounts/${enc(acct)}/orders`, { body, prepared })
  }
  dryRunComplex(acct: string, body: unknown) {
    return this.t.request('POST', `/accounts/${enc(acct)}/complex-orders/dry-run`, { body })
  }
  submitComplex(acct: string, body: unknown, prepared = false) {
    return this.t.request('POST', `/accounts/${enc(acct)}/complex-orders`, { body, prepared })
  }
  cancel(acct: string, id: string, prepared = false) {
    return this.t.request('DELETE', `/accounts/${enc(acct)}/orders/${enc(id)}`, { prepared })
  }
  cancelComplex(acct: string, id: string, prepared = false) {
    return this.t.request('DELETE', `/accounts/${enc(acct)}/complex-orders/${enc(id)}`, { prepared })
  }
  replace(acct: string, id: string, body: unknown, prepared = false) {
    return this.t.request('PUT', `/accounts/${enc(acct)}/orders/${enc(id)}`, { body, prepared })
  }
  dryRunReplace(acct: string, id: string, body: unknown) {
    return this.t.request('POST', `/accounts/${enc(acct)}/orders/${enc(id)}/dry-run`, { body })
  }

  async quoteToken(): Promise<{ token: string; url: string; level: string }> {
    const r = await this.t.request('GET', '/api-quote-tokens')
    holdSecret('quote token', r.data.token)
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
    const [r, equities] = await Promise.all([
      this.t.request('GET', `/option-chains/${enc(symbol)}/nested`),
      this.equities([symbol]).catch(() => [])
    ])
    // Options on shares and ETFs are American style; index options mostly are not, so only a definite "not an index" counts.
    const american = equities.find((e) => e.symbol === symbol)?.['is-index'] === false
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
      expirations.push(...mapExpirations(it.expirations, () => ({ root: it['root-symbol'], chainType: it['option-chain-type'] })))
    }
    expirations.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : (a.root ?? '').localeCompare(b.root ?? '')))
    return { underlying: symbol, instrumentType: 'Equity Option', sharesPerContract: shares, ...(american ? { american } : {}), tickSizes, expirations }
  }

  async futuresChain(product: string): Promise<OptionChain> {
    const code = product.replace(/^\//, '')
    const r = await this.t.request('GET', `/futures-option-chains/${enc(code)}/nested`)
    const futuresBySymbol = new Map<string, any>()
    for (const f of r.data?.futures ?? []) futuresBySymbol.set(f.symbol, f)
    // The nested answer doesn't always say how a future streams, and options are priced off their own one.
    const unnamed = [...futuresBySymbol.values()].filter((f) => !f['streamer-symbol']).map((f) => f.symbol)
    if (unnamed.length) for (const f of await this.futures({ symbol: unnamed }).catch(() => [])) futuresBySymbol.set(f.symbol, { ...futuresBySymbol.get(f.symbol), 'streamer-symbol': f['streamer-symbol'] })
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

  /** `GET /market-metrics` for up to 100 symbols (IV index/rank/percentile, HV, per-expiration IV, earnings, dividends). */
  async marketMetrics(symbols: string[]): Promise<MarketMetrics[]> {
    if (!symbols.length) return []
    const r = await this.t.request('GET', '/market-metrics', { query: { symbols: symbols.join(',') } })
    return mapMarketMetricsResponse(r)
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

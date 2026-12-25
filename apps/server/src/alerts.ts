import { randomUUID } from 'node:crypto'
import type { LiveTrade } from '@tasty-desk/core'
import { priceText } from '@tasty-desk/core/orderWords'
import type { InstrumentType, PriceAlert, PriceAlerts } from '@tasty-desk/core/types'
import { ALERT_LIMITS, ERR, RpcError } from '@tasty-desk/protocol'

/** Floating point only: a trade at the price is a trade at the price. */
const EPS = 1e-9
/** As it is said and kept: 504.53, not the 504.53000000000003 of a sum. */
const exact = (v: number) => Number(v.toPrecision(12))
/** How long setting an alert waits for the feed to say the last trade. */
const TRADE_WAIT_MS = 4000

/** What it needs of the market data hub. */
export interface AlertFeed {
  readonly isConnected: boolean
  readonly isRealtime: boolean
  watchTrades(symbol: string, on: (t: LiveTrade) => void): () => void
  liveTrade(symbol: string): Readonly<LiveTrade> | undefined
}

export interface AlertDeps {
  feed: AlertFeed
  load(): PriceAlerts | undefined
  save(list: PriceAlerts): void
  changed(list: PriceAlerts): void
  log(line: string): void
  waitMs?: number
}

/** Only a future can trade at zero or below; for anything else such a price is no price. */
const isPrice = (type: InstrumentType, v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= 1e9 && (type === 'Future' || v > 0)
const isReached = (a: PriceAlert, last: number) => (a.side === 'above' ? last >= a.price - EPS : last <= a.price + EPS)

/**
 * Price alerts. The server watches them itself, with or without an app
 * connected, against one price: the last trade, as the live, real-time stream
 * says it. A bid or an ask never counts, so neither a wide nor a crossed one
 * can reach an alert, and nothing kept from an earlier connection is looked at.
 *
 * Which way the price has to go is settled once, by the last trade when the
 * alert is set. From then on the first trade at the price or beyond it reaches
 * it: a jump across counts, and so does the first trade heard after the server
 * or its stream was away.
 *
 * It knows nothing of orders and has no way to send one.
 */
export class AlertService {
  private items: PriceAlert[] = []
  private watching = new Map<string, () => void>()
  private started = false

  constructor(private deps: AlertDeps) {}

  start() {
    this.started = true
    this.items = this.deps.load()?.alerts ?? []
    this.watch()
  }

  stop() {
    this.started = false
    this.watch()
  }

  list(): PriceAlerts {
    return { alerts: this.items }
  }

  async add(p: Pick<PriceAlert, 'symbol' | 'instrumentType' | 'streamerSymbol' | 'price'>): Promise<PriceAlert> {
    this.check(p.instrumentType, p.price)
    return this.withLast(p.streamerSymbol, p.instrumentType, (last) => {
      const twin = this.waiting().find((a) => a.streamerSymbol === p.streamerSymbol && Math.abs(a.price - p.price) < EPS)
      if (twin) return twin
      if (this.waiting().length >= ALERT_LIMITS.waiting) throw new RpcError(ERR.badRequest, `There are ${ALERT_LIMITS.waiting} alerts already. Remove one first.`)
      const alert: PriceAlert = { id: randomUUID(), symbol: p.symbol, instrumentType: p.instrumentType, streamerSymbol: p.streamerSymbol, price: p.price, ...from(p.price, last), createdAt: Date.now() }
      this.keep([...this.items, alert])
      return alert
    })
  }

  async move(id: string, price: number): Promise<PriceAlert> {
    const { instrumentType, streamerSymbol } = this.stillWaiting(id)
    this.check(instrumentType, price)
    return this.withLast(streamerSymbol, instrumentType, (last) => {
      // it can have been reached or removed while this waited
      const old = this.stillWaiting(id)
      const alert: PriceAlert = { ...old, price, ...from(price, last) }
      this.keep(this.items.map((a) => (a.id === id ? alert : a)))
      return alert
    })
  }

  /** One that is gone already is fine: that is what was asked for. */
  remove(ids: string[]) {
    const left = this.items.filter((a) => !ids.includes(a.id))
    if (left.length !== this.items.length) this.keep(left)
  }

  // ------------------------------------------------------------ watching

  private onTrade(streamerSymbol: string, t: LiveTrade) {
    const hit = (a: PriceAlert) =>
      !a.reached &&
      a.streamerSymbol === streamerSymbol &&
      isPrice(a.instrumentType, t.price) &&
      // a trade from before it was set, sent late
      t.at >= a.from.at &&
      isReached(a, t.price)
    if (!this.items.some(hit)) return
    this.items = this.items.map((a) => (hit(a) ? { ...a, reached: { price: exact(t.price), at: t.at } } : a))
    // Saved before it is told, so a restart in between cannot say it twice. If it cannot be saved it is still told.
    try {
      this.save()
    } catch (e) {
      this.deps.log(`could not save a price alert that was reached: ${(e as Error).message}`)
    }
    this.told()
  }

  private watch() {
    const want = new Set(this.started ? this.waiting().map((a) => a.streamerSymbol) : [])
    for (const [sym, stop] of this.watching)
      if (!want.has(sym)) {
        this.watching.delete(sym)
        stop()
      }
    for (const sym of want) if (!this.watching.has(sym)) this.watching.set(sym, this.deps.feed.watchTrades(sym, (t) => this.onTrade(sym, t)))
  }

  // ------------------------------------------------------------ the list

  private waiting() {
    return this.items.filter((a) => !a.reached)
  }

  private stillWaiting(id: string): PriceAlert {
    const a = this.items.find((x) => x.id === id)
    if (!a) throw new RpcError(ERR.notFound, 'That alert was removed.')
    if (a.reached) throw new RpcError(ERR.badRequest, `That alert was reached already, at ${priceText(a.reached.price)}.`)
    return a
  }

  /** A change someone asked for: if it cannot be saved it did not happen. */
  private keep(items: PriceAlert[]) {
    const before = this.items
    this.items = items
    try {
      this.save()
    } catch (e) {
      this.items = before
      throw e
    }
    this.told()
  }

  private save() {
    const reached = this.items.filter((a) => a.reached).sort((a, b) => b.reached!.at - a.reached!.at)
    const old = new Set(reached.slice(ALERT_LIMITS.reached))
    if (old.size) this.items = this.items.filter((a) => !old.has(a))
    this.deps.save(this.list())
  }

  private told() {
    this.watch()
    this.deps.changed(this.list())
  }

  // ------------------------------------------------------------ the last trade

  private check(type: InstrumentType, price: unknown) {
    if (!isPrice(type, price)) throw new RpcError(ERR.badRequest, 'That is not a price.')
  }

  /** `use` gets the last trade as the live stream says it, asked for if nothing streams it yet. */
  private async withLast(symbol: string, type: InstrumentType, use: (last: LiveTrade) => PriceAlert): Promise<PriceAlert> {
    const { feed } = this.deps
    let stop = () => {}
    try {
      const last =
        feed.liveTrade(symbol) ??
        (feed.isRealtime
          ? await new Promise<LiveTrade | undefined>((resolve) => {
              const timer = setTimeout(resolve, this.deps.waitMs ?? TRADE_WAIT_MS)
              const unwatch = feed.watchTrades(symbol, resolve)
              stop = () => {
                clearTimeout(timer)
                unwatch()
              }
            })
          : undefined)
      if (!feed.isConnected) throw new RpcError(ERR.notConnected, 'The server has no live prices right now, so it cannot tell above from below. Try again when Quotes is connected.')
      if (!feed.isRealtime) throw new RpcError(ERR.badRequest, 'Prices are delayed on this login, and an alert needs live ones.')
      if (!last || !isPrice(type, last.price)) throw new RpcError(ERR.badRequest, 'It has no last trade yet, so there is nothing to compare the price with.')
      return use({ price: exact(last.price), at: last.at })
    } finally {
      stop()
    }
  }
}

function from(price: number, last: LiveTrade): Pick<PriceAlert, 'side' | 'from'> {
  if (Math.abs(price - last.price) < EPS) throw new RpcError(ERR.badRequest, `The last trade is at ${priceText(last.price)} already. Choose another price.`)
  return { side: price > last.price ? 'above' : 'below', from: { price: last.price, at: last.at } }
}

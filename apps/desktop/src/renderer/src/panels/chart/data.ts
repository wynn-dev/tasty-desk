import type { ChartState, OrderLine, SymbolChartState } from '@tasty-desk/charts'
import type { Candle, Order } from '@shared/types'
import { isDone, isUnconfirmed, wholeOrder } from '@tasty-desk/core/orderStatus'
import { canChangeOrder } from '@tasty-desk/core/orders'
import { leftOf, unknownPrices } from '@tasty-desk/core/orderWords'

/** Chart intervals (the engine's notation) and what is asked from the server for each. */
export const INTERVALS = ['1m', '3m', '5m', '15m', '30m', '1h', '2h', '4h', '1d', '1w', '1M'] as const
export type ChartInterval = (typeof INTERVALS)[number]
export const FAVORITE_INTERVALS: ChartInterval[] = ['1m', '5m', '15m', '1h', '4h', '1d', '1w', '1M']
export const INTERVAL_LABEL: Record<ChartInterval, string> = {
  '1m': '1m',
  '3m': '3m',
  '5m': '5m',
  '15m': '15m',
  '30m': '30m',
  '1h': '1H',
  '2h': '2H',
  '4h': '4H',
  '1d': 'D',
  '1w': 'W',
  '1M': 'M'
}

/** DXLink candle period for an interval. Months are built here from daily bars. */
export const serverPeriod = (iv: string) => (iv === '1M' ? '1d' : iv)

const LOOKBACK_DAYS: Record<string, number> = {
  '1m': 3,
  '3m': 7,
  '5m': 12,
  '15m': 30,
  '30m': 45,
  '1h': 120,
  '2h': 200,
  '4h': 365,
  '1d': 1100,
  '1w': 3650,
  '1M': 3650
}
export const lookbackFrom = (iv: string) => Date.now() - (LOOKBACK_DAYS[iv] ?? 30) * 86400_000

export const isInterval = (v: unknown): v is ChartInterval => typeof v === 'string' && (INTERVALS as readonly string[]).includes(v)

/** Older layouts stored lightweight-charts periods; map them onto the engine's. */
export function normalizeInterval(v: unknown): ChartInterval {
  if (isInterval(v)) return v
  return '5m'
}

// ---------------------------------------------------------------------------
// Monthly bars from daily bars (calendar months in New York time).

const monthOf = (() => {
  const f = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit' })
  const cache = new Map<number, string>()
  return (t: number) => {
    const day = Math.floor(t / 86400)
    let m = cache.get(day)
    if (!m) {
      m = f.format(t * 1000)
      if (cache.size > 20_000) cache.clear()
      cache.set(day, m)
    }
    return m
  }
})()

export class MonthBuilder {
  private days = new Map<number, Candle>()

  /** Replace the daily history; returns the monthly bars. */
  set(daily: Candle[]): Candle[] {
    this.days = new Map(daily.map((c) => [c.time, c]))
    return this.all()
  }

  /** Merge streamed daily bars; returns the monthly bars that changed. */
  update(daily: Candle[]): Candle[] {
    const months = new Set<string>()
    for (const c of daily) {
      this.days.set(c.time, c)
      months.add(monthOf(c.time))
    }
    return this.all().filter((m) => months.has(monthOf(m.time)))
  }

  private all(): Candle[] {
    const out: Candle[] = []
    let cur: Candle | null = null
    let key = ''
    for (const c of [...this.days.values()].sort((a, b) => a.time - b.time)) {
      const k = monthOf(c.time)
      if (!cur || k !== key) {
        if (cur) out.push(cur)
        cur = { time: c.time, open: c.open, high: c.high, low: c.low, close: c.close, volume: c.volume }
        key = k
      } else {
        cur.high = Math.max(cur.high, c.high)
        cur.low = Math.min(cur.low, c.low)
        cur.close = c.close
        cur.volume += c.volume
      }
    }
    if (cur) out.push(cur)
    return out
  }
}

// ---------------------------------------------------------------------------
// Trading overlays

const ORDER_LABEL: Record<string, string> = { Limit: 'LMT', Stop: 'STP', 'Stop Limit': 'STP LMT', Market: 'MKT' }

export interface OverlayRights {
  /** device holds `modify` */
  canModify: boolean
  readOnly: boolean
  locked: boolean
}

/**
 * Working single-leg orders in the charted symbol as order lines. Limit and
 * stop orders can be dragged (one price to move); stop-limits show both
 * prices but stay put, and one that lacks a price in its report says which, on
 * the line of the other. One whose reports disagree is "unconfirmed". Drags and cancels need `modify`, a writable server
 * and an unlocked app.
 */
export function orderLines(orders: Order[], symbol: string | undefined, rights: OverlayRights): OrderLine[] {
  if (!symbol) return []
  const may = rights.canModify && !rights.readOnly && !rights.locked
  const out: OrderLine[] = []
  for (const o of orders) {
    const { legs } = wholeOrder(o)
    if (isDone(o) || legs.length !== 1) continue
    const leg = legs[0]!
    if (leg.symbol !== symbol || !leg.action) continue
    const side = /^Buy/.test(leg.action) ? 'buy' : 'sell'
    const quantity = leftOf(o, leg)
    const base = { quantity, side, unconfirmed: isUnconfirmed(o), cancellable: may && o.cancellable } as const
    const label = (...words: string[]) => [...words, ...(base.unconfirmed ? ['unconfirmed'] : [])].join(', ')
    if (o.orderType === 'Stop' && o.stopTrigger !== undefined) out.push({ ...base, id: o.id, price: o.stopTrigger, label: label('STP'), draggable: may && canChangeOrder(o) })
    else if (o.orderType === 'Limit' && o.price !== undefined) out.push({ ...base, id: o.id, price: o.price, label: label('LMT'), draggable: may && canChangeOrder(o) })
    else if (o.orderType === 'Stop Limit' && (o.price ?? o.stopTrigger) !== undefined) {
      out.push({ ...base, id: o.id, price: (o.price ?? o.stopTrigger)!, label: label('STP LMT', ...unknownPrices(o)), draggable: false })
      if (o.price !== undefined && o.stopTrigger !== undefined) out.push({ ...base, id: `${o.id}:stop`, order: o.id, price: o.stopTrigger, label: label('STP'), draggable: false, cancellable: false })
    } else if (o.price !== undefined) out.push({ ...base, id: o.id, price: o.price, label: label(o.orderType ? ORDER_LABEL[o.orderType] ?? o.orderType : 'Type unknown'), draggable: false })
    if (!o.orderType && o.stopTrigger !== undefined) {
      const trigger = o.price === undefined ? { id: o.id } : { id: `${o.id}:stop`, order: o.id, cancellable: false }
      out.push({ ...base, ...trigger, price: o.stopTrigger, label: label('Type unknown, stop'), draggable: false })
    }
  }
  return out
}

// ---------------------------------------------------------------------------
// Per-symbol state shared through the server (`chart/<symbol>`)

export function pickSymbolState(s: ChartState): SymbolChartState {
  return {
    v: 1,
    seriesType: s.seriesType,
    showVolume: s.showVolume,
    priceMode: s.priceScale.mode,
    indicators: s.indicators,
    panes: s.panes,
    drawings: s.drawings
  }
}

export function toEngineState(s: SymbolChartState): Partial<ChartState> {
  return {
    seriesType: s.seriesType,
    showVolume: s.showVolume,
    priceScale: { mode: s.priceMode, autoScale: true },
    indicators: s.indicators,
    panes: s.panes,
    drawings: s.drawings
  }
}

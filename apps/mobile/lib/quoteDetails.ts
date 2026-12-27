// What the quote sheet lists, in its order (app/QuoteDetails.tsx draws it). Pure.
import { expirationKey, putCallRatio } from '@tasty-desk/core/options'
import type { ChainExpiration, MarketMetrics, OptionChain, Quote } from '@tasty-desk/core/types'
import { headerStats, type Activity } from './chain'
import { compact, ivPct, priceDecimals, px } from './format'

export interface Detail {
  id: string
  label: string
  value: string
  /** said after the value, smaller: a size, or what an estimate is */
  note?: string
  /** a value that says there is none */
  dim?: boolean
  /** streams with the quote: grey until the stream is live */
  live?: boolean
}

const NAMES: Record<string, string> = { ivp: 'IV percentile', ivhv: 'IV less HV 30', exdiv: 'Ex-dividend' }

/** `metrics`: undefined while loading, null where there are none. `activity`: undefined while it is counted, null where nothing is listed. */
export function quoteDetails(q: Quote | undefined, metrics: MarketMetrics | undefined | null, activity: Activity | undefined | null, today: string): Detail[] {
  const live = (id: string, label: string, value: string, note?: string): Detail => ({ id, label, value, note, live: true, dim: value === '—' })
  const size = (n: number | undefined) => (n === undefined ? undefined : `× ${compact(n)}`)
  const ratio = (id: string, label: string, puts?: number, calls?: number): Detail => {
    const r = puts === undefined || calls === undefined ? undefined : putCallRatio(puts, calls)
    return { id, label, value: activity ? (r === undefined ? 'n/a' : r.toFixed(2)) : '…', dim: r === undefined }
  }
  return [
    live('bid', 'Bid', px(q?.bid), size(q?.bidSize)),
    live('ask', 'Ask', px(q?.ask), size(q?.askSize)),
    live('spread', 'Spread', q?.bid !== undefined && q.ask !== undefined ? (q.ask - q.bid).toFixed(priceDecimals(q.ask)) : '—'),
    live('low', 'Low', px(q?.low)),
    live('high', 'High', px(q?.high)),
    live('open', 'Open', px(q?.open)),
    live('prev', 'Previous close', px(q?.prevClose)),
    live('volume', 'Volume', compact(q?.volume)),
    live('iv', 'Volatility', ivPct(q?.iv ?? metrics?.ivIndex)),
    ...(metrics === null ? [] : headerStats(metrics, today).map((s): Detail => ({ ...s, label: NAMES[s.id] ?? s.label }))),
    ...(activity === null ? [] : [ratio('pcv', 'Put/call volume', activity?.putVolume, activity?.callVolume), ratio('pco', 'Put/call interest', activity?.putOi, activity?.callOi)])
  ]
}

/** The expiration Options is on: the picked one, or the first at least a week out. */
export function shownExpiration(chain: OptionChain, picked?: string): ChainExpiration | undefined {
  const byDate = [...chain.expirations].filter((e) => e.strikes.length).sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
  return byDate.find((e) => expirationKey(e) === picked) ?? byDate.find((e) => e.dte >= 7) ?? byDate[byDate.length - 1]
}

/** Where the last price and the open stand between the day's low and high, 0 to 1. */
export function dayRange(q: Quote | undefined): { last: number; open?: number } | undefined {
  if (q?.low === undefined || q.high === undefined || q.last === undefined || !(q.high > q.low)) return undefined
  const at = (v: number) => Math.min(1, Math.max(0, (v - q.low!) / (q.high! - q.low!)))
  return { last: at(q.last), open: q.open === undefined ? undefined : at(q.open) }
}

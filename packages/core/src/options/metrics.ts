// tastytrade `/market-metrics` → MarketMetrics.
//
// tastytrade sends numbers as strings. Most volatilities are decimals
// (`implied-volatility-index` 0.1834), but the 30-day IV / HV fields are in
// percent (`historical-volatility-30-day` "14.27"). We normalize everything to
// decimals. Ranks and percentiles are decimals too; values above 1 are taken
// as percent (some rank sources report 0..100).

import type { MarketMetrics } from '../types'

const num = (v: unknown): number | undefined => {
  if (v === null || v === undefined || v === '') return undefined
  const x = typeof v === 'number' ? v : Number(v)
  return Number.isFinite(x) ? x : undefined
}
const pctToDec = (v: unknown) => {
  const x = num(v)
  return x === undefined ? undefined : x / 100
}
const unit = (v: unknown) => {
  const x = num(v)
  return x === undefined ? undefined : x > 1 ? x / 100 : x
}
const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined)
const bool = (v: unknown) => (typeof v === 'boolean' ? v : v === 'true' ? true : v === 'false' ? false : undefined)

/** Drop undefined fields so the JSON stays small. */
function compact<T extends object>(o: T): T {
  for (const k of Object.keys(o) as (keyof T)[]) if (o[k] === undefined) delete o[k]
  return o
}

export function mapMarketMetrics(d: any, fetchedAt = Date.now()): MarketMetrics | undefined {
  if (!d || typeof d !== 'object' || typeof d.symbol !== 'string') return undefined
  const e = d.earnings && typeof d.earnings === 'object' ? d.earnings : undefined
  const earnings = e
    ? compact({
        date: str(e['expected-report-date']),
        estimated: bool(e.estimated),
        timeOfDay: str(e['time-of-day']),
        lateFlag: bool(e['late-flag']),
        visible: bool(e.visible)
      })
    : undefined
  const exps = Array.isArray(d['option-expiration-implied-volatilities']) ? d['option-expiration-implied-volatilities'] : []
  return compact<MarketMetrics>({
    symbol: d.symbol,
    ivIndex: num(d['implied-volatility-index']),
    ivIndex15d: num(d['implied-volatility-index-15-day']),
    ivIndex5dChange: num(d['implied-volatility-index-5-day-change']),
    ivRank: unit(d['implied-volatility-index-rank'] ?? d['tw-implied-volatility-index-rank']),
    ivRankTos: unit(d['tos-implied-volatility-index-rank']),
    ivRankSource: str(d['implied-volatility-index-rank-source']),
    ivPercentile: unit(d['implied-volatility-percentile']),
    iv30: pctToDec(d['implied-volatility-30-day']),
    hv30: pctToDec(d['historical-volatility-30-day']),
    hv60: pctToDec(d['historical-volatility-60-day']),
    hv90: pctToDec(d['historical-volatility-90-day']),
    ivHv30Diff: pctToDec(d['iv-hv-30-day-difference']),
    liquidityRating: num(d['liquidity-rating']),
    liquidityRank: num(d['liquidity-rank']),
    beta: num(d.beta),
    corrSpy3m: num(d['corr-spy-3month']),
    dividendYield: num(d['dividend-yield']),
    dividendExDate: str(d['dividend-ex-date']),
    dividendPayDate: str(d['dividend-pay-date']),
    earnings: earnings && Object.keys(earnings).length ? earnings : undefined,
    borrowRate: num(d['borrow-rate']),
    lendability: str(d.lendability),
    expirationIvs: exps
      .map((x: any) =>
        compact({
          date: str(x?.['expiration-date']) ?? '',
          chainType: str(x?.['option-chain-type']),
          settlement: str(x?.['settlement-type']),
          iv: num(x?.['implied-volatility']) ?? NaN
        })
      )
      .filter((x: { date: string; iv: number }) => x.date && x.iv > 0)
      .sort((a: { date: string }, b: { date: string }) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0)),
    fetchedAt
  })
}

/** `GET /market-metrics?symbols=A,B` response → metrics (malformed items skipped). */
export function mapMarketMetricsResponse(r: any, fetchedAt = Date.now()): MarketMetrics[] {
  const items = r?.data?.items
  if (!Array.isArray(items)) throw new Error('Malformed market-metrics response')
  return items.map((i: unknown) => mapMarketMetrics(i, fetchedAt)).filter((m): m is MarketMetrics => !!m)
}

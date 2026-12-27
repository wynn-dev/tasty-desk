// The chart's intervals, and which one a symbol has. The bar and every chart
// read it here, so they always agree.
import { chartPrefs, keepInterval } from './chartPrefs'
import { createStore, useStore } from './store'

export const INTERVALS = [
  { id: '1m', period: '1m', days: 2 },
  { id: '5m', period: '5m', days: 10 },
  { id: '15m', period: '15m', days: 20 },
  { id: '30m', period: '30m', days: 40 },
  { id: '1h', period: '1h', days: 90 },
  { id: '4h', period: '4h', days: 365 },
  { id: '1D', period: '1d', days: 5 * 365 },
  { id: '1W', period: '1w', days: 12 * 365 },
  { id: '1M', period: '1mo', days: 30 * 365 }
] as const
export type IntervalId = (typeof INTERVALS)[number]['id']

const changes = createStore(0)
export const intervalOf = (symbol: string): IntervalId => INTERVALS.find((i) => i.id === chartPrefs(symbol).interval)?.id ?? '5m'

export function setInterval(symbol: string, id: IntervalId) {
  keepInterval(symbol, id)
  changes.set((n) => n + 1)
}

export function useInterval(symbol: string): IntervalId {
  return useStore(changes, () => intervalOf(symbol))
}

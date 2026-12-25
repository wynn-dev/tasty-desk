import { contractOf } from '@tasty-desk/core/orderWords'
import type { PriceAlert } from './types'

/** The server's price alerts, as every window has them. */
export interface AlertsView {
  alerts: PriceAlert[]
  /** why none can be set, moved or removed now */
  locked?: string
}

/** What an alert is on: "MSFT", "/ESZ6", "AAPL 12/18/26 250C". */
export const alertName = (a: Pick<PriceAlert, 'symbol' | 'instrumentType'>) => contractOf(a)

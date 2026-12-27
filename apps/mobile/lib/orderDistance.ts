import { isUnconfirmed, namedLeg, wholeOrder } from '@tasty-desk/core/orderStatus'
import { quoteMid } from '@tasty-desk/core/orders'
import { occToStreamer } from '@tasty-desk/core/symbols'
import type { Order, Position, Quote } from '@tasty-desk/core/types'

/** Only compare a price with the very same instrument. A spread has no
 * single quote. Futures use their contract's streamer name, never the root. */
export function orderStream(o: Order, positions: readonly Position[]) {
  const { legs } = wholeOrder(o)
  const leg = legs[0]
  if (!leg || !namedLeg(leg) || legs.length !== 1 || isUnconfirmed(o)) return
  const held = positions.find((p) => p.symbol === leg.symbol && p.instrumentType === leg.instrumentType)
  if (held?.streamerSymbol) return held.streamerSymbol
  if (leg.instrumentType === 'Equity') return leg.symbol
  if (leg.instrumentType === 'Equity Option') return occToStreamer(leg.symbol) ?? undefined
}

/** At the price the ring is full. At 1%, 2% and 4% away, half, a third and a fifth. */
export function orderDistance(o: Order, quote?: Quote) {
  const mark = quoteMid(quote)
  const price = o.orderType === 'Stop' || o.orderType === 'Stop Limit' ? o.stopTrigger : o.orderType === 'Limit' ? o.price : undefined
  if (!mark || price === undefined) return
  const away = 100 * Math.abs(price - mark) / mark
  return { text: away.toFixed(away < 10 ? 1 : 0) + '% away', progress: 1 / (1 + away) }
}

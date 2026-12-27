// Display only. The position and each exit keep their own reported size.
import { isUnconfirmed, wholeOrder } from '@tasty-desk/core/orderStatus'
import { orderRole } from '@tasty-desk/core/orders'
import type { Order, Position } from '@tasty-desk/core/types'
import type { SentBracket } from './brackets'

export interface Exit {
  kind: 'Stop' | 'Target'
  order: Order
  price?: number
  state: string
}

/** Single-contract exits in this account. A spread, an entry and an order
 * waiting for its parent must never look like a working stop. */
export function exitsOf(p: Position, working: readonly Order[], followed: SentBracket[], uncertain: (o: Order) => boolean) {
  const exits: Exit[] = []
  const side = p.quantity < 0 ? 'Buy' : 'Sell'
  for (const order of working) {
    if (order.accountNumber !== p.accountNumber || wholeOrder(order).legs.length !== 1) continue
    const leg = order.legs[0]
    if (leg?.symbol !== p.symbol || leg.instrumentType !== p.instrumentType || !(leg.action === side + ' to Close' || (p.instrumentType === 'Future' && leg.action === side))) continue
    const role = orderRole(order)
    const kind = role === 'take profit' ? 'Target' : role === 'stop loss' ? 'Stop' : undefined
    if (!kind) continue
    const state = isUnconfirmed(order) || uncertain(order) ? 'Unconfirmed' : order.status === 'Live' ? 'Working' : order.status ?? 'Unknown'
    exits.push({ kind, order, state, price: kind === 'Stop' ? order.stopTrigger : order.price })
  }
  const lost = followed.flatMap((b) => {
    if (b.accountNumber !== p.accountNumber) return []
    const entry = b.record?.request?.['trigger-order'] as { legs?: { symbol?: string; 'instrument-type'?: string; action?: string }[] } | undefined
    const leg = entry?.legs?.[0]
    const entrySide = p.quantity < 0 ? 'Sell' : 'Buy'
    if (leg?.symbol !== p.symbol || leg['instrument-type'] !== p.instrumentType) return []
    return leg.action === entrySide + ' to Open' || (p.instrumentType === 'Future' && leg.action === entrySide) ? b.lost : []
  })
  const stop = lost.find((l) => l.exit === 'stop loss')
  const target = lost.find((l) => l.exit === 'take profit')
  const warning = stop ? stop.unconfirmed ? 'Stop unconfirmed' : 'Stop lost'
    : target ? target.unconfirmed ? 'Target unconfirmed' : 'Target lost'
    : !exits.length ? 'No exits'
    : !exits.some((e) => e.kind === 'Stop') ? 'No stop'
    : !exits.some((e) => e.kind === 'Stop' && e.state === 'Working' && e.price !== undefined) ? 'Check stop'
    : undefined
  return { exits, warning }
}

/** Linear price scale. Leave space beyond both ends for ticks and the dot.
 * Short positions keep the same price direction, with the stop on the right. */
export function trackOf(average: number | undefined, mark: number | undefined, exits: Exit[]) {
  const ticks = exits.filter((e) => e.state === 'Working' && e.price !== undefined)
  const prices = [average, mark, ...ticks.map((e) => e.price)].filter((v): v is number => v !== undefined)
  const low = Math.min(...prices)
  const span = Math.max(...prices) - low
  const at = (price: number) => span ? 9 + 82 * (price - low) / span : 50
  return {
    average: average === undefined ? undefined : at(average),
    mark: mark === undefined ? undefined : at(mark),
    ticks: ticks.map((e) => ({ id: e.order.id, kind: e.kind, at: at(e.price!) }))
  }
}

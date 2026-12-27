// The lines a chart draws for what is held and what works, and the words on
// their tags. Words only: a tag opens or changes nothing by itself.
import type { OrderLine, PositionLine } from '@tasty-desk/charts'
import { isUnconfirmed } from '@tasty-desk/core/orderStatus'
import { unknownPrices } from '@tasty-desk/core/orderWords'
import { positionLines } from '@tasty-desk/core/pnl'
import type { LegKnown, Order, Position } from '@tasty-desk/core/types'
import type { SentBracket } from './brackets'
import { px } from './format'
import { linePrice } from './orderRows'
import { exitsOf, type Exit } from './positionTrack'
import { SETTLING_WORDS, type Settling } from './settling'
import { leftOf, orderPrice } from './ticket'

/** +$243, −$1,210: whole dollars, with a minus as wide as the plus. */
export const dollars = (v: number) => {
  const n = Math.round(v)
  return `${n < 0 ? '−' : '+'}$${String(Math.abs(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ',')}`
}

export interface Held {
  positions: readonly Position[]
  /** From `useOrders`: with those of other symbols, which are exits of nothing here. */
  working: readonly Order[]
  followed: SentBracket[]
  /** Its replacement may work already. */
  uncertain: (o: Order) => boolean
  settling?: Settling
}

const gain = (p: Position, price: number | undefined) =>
  price === undefined || p.averageOpenPrice === undefined || p.multiplier === undefined ? undefined : (price - p.averageOpenPrice) * p.quantity * p.multiplier

const lots = (p: Position) => (p.quantity < 0 ? `${-p.quantity} short` : `${p.quantity}`)

/** "100 at 184.10 +$243", and in a second colour what its exits lack: "No exits", "Stop lost". */
export function positionTags(symbol: string, { positions, working, followed, uncertain, settling }: Held): PositionLine[] {
  const held = new Map(positions.map((p) => [p.key, p]))
  return positionLines([...positions], symbol).map((line) => {
    const p = held.get(line.id)!
    const { warning } = exitsOf(p, working, followed, uncertain)
    const note = p.stale ? { text: SETTLING_WORDS[settling ?? 'updating'] } : warning ? { text: warning, warn: warning === 'Stop lost' } : undefined
    return {
      ...line,
      words(last) {
        const made = p.stale ? undefined : gain(p, last)
        return `${lots(p)} at ${px(p.averageOpenPrice)}${made === undefined ? '' : ` ${dollars(made)}`}`
      },
      ...(note ? { note } : null)
    }
  })
}

const TYPE: Record<string, string> = { Limit: 'limit', Stop: 'stop', 'Stop Limit': 'stop limit', Market: 'market' }

/**
 * An exit of what is held says what it closes and what that makes: "Stop 100
 * −$210". Any other order says what it does: "Buy 100 limit".
 */
export function orderTags(orders: readonly (Order & { legs: [LegKnown]; editable?: boolean })[], held: Held, canDrag: boolean): OrderLine[] {
  const exits = new Map<string, { p: Position; kind: Exit['kind'] }>()
  for (const p of held.positions) for (const e of exitsOf(p, held.working, held.followed, held.uncertain).exits) exits.set(e.order.id, { p, kind: e.kind })
  return orders.map((o) => {
    const [leg] = o.legs
    const quantity = leftOf(o, leg)
    const buy = leg.action.startsWith('Buy')
    const unconfirmed = isUnconfirmed(o) || held.uncertain(o)
    const exit = exits.get(o.id)
    const doubts = [...unknownPrices(o), ...(unconfirmed ? ['unconfirmed'] : [])].map((w) => `, ${w}`).join('')
    return {
      id: o.id,
      price: linePrice(o)!,
      quantity,
      side: buy ? 'buy' : 'sell',
      unconfirmed,
      name: exit?.kind ?? (buy ? 'Buy' : 'Sell'),
      ...(exit ? { tone: exit.kind === 'Stop' ? ('down' as const) : ('up' as const) } : null),
      words(price) {
        if (!exit) return `${buy ? 'Buy' : 'Sell'} ${quantity} ${TYPE[o.orderType ?? ''] ?? 'order'}${doubts}`
        const { p } = exit
        const made = p.averageOpenPrice === undefined || p.multiplier === undefined ? undefined : (price - p.averageOpenPrice) * p.multiplier * Math.min(quantity, Math.abs(p.quantity)) * Math.sign(p.quantity)
        return `${exit.kind} ${quantity}${made === undefined || p.stale ? '' : ` ${dollars(made)}`}${doubts}`
      },
      draggable: canDrag && !!o.editable && orderPrice(o) !== undefined,
      cancellable: false
    }
  })
}

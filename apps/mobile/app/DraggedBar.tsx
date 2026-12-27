// A working order's line that was let go at another price, in the bar: what the
// order would become, what it was, and Review. Nothing is asked of the server
// before that (lib/draggedOrder.ts).
import { useMemo } from 'react'
import { useBarTake } from '../lib/barTakes'
import { dragged, dropDragged, reviewDragged, type Dragged } from '../lib/draggedOrder'
import { haptic } from '../lib/haptics'
import { orderSheet } from '../lib/orderSheet'
import { orderHead } from '../lib/reviewWords'
import { useStore } from '../lib/store'
import { orderPrice, priceText } from '../lib/ticket'
import { Sign } from './Sign'

export function useDraggedBar() {
  const d = useStore(dragged)
  const open = !!useStore(orderSheet)
  useBarTake('dragged', useMemo(() => (d && !open ? <DraggedBar {...d} /> : null), [d, open]))
}

function DraggedBar({ order, price }: Dragged) {
  return (
    <div className="barRow" style={{ padding: '0 6px 0 4px', gap: 6 }} role="status" data-testid="dragged-order">
      <button
        type="button"
        className="tkStep tkClose"
        aria-label="Leave the order as it is"
        data-testid="dragged-drop"
        onClick={() => {
          haptic.select()
          dropDragged()
        }}
      >
        <Sign name="xmark" size={14} tone="muted" />
      </button>
      <span className="barLines tkDragged" aria-label={`${orderHead(order).title} at ${priceText(price)}. It was ${priceText(orderPrice(order)!)}`}>
        <span className="barName">{`${order.orderType === 'Stop Limit' ? 'Stop limit' : order.orderType} ${priceText(price)}`}</span>
        <span className="barPrice muted">{`was ${priceText(orderPrice(order)!)}`}</span>
      </span>
      <button
        type="button"
        className="barTrade"
        style={{ padding: '0 16px' }}
        data-testid="dragged-review"
        onClick={() => {
          haptic.select()
          reviewDragged()
        }}
      >
        Review
      </button>
    </div>
  )
}

// A working order's line that was dragged on the chart and let go. That asks
// for nothing yet: the bar says the old price and the new one, with Review, and
// Review opens the change for that price, as typing it would. Until then, and
// while its change is open, the line stays where it was let go. Anything else
// the person does drops it, and so does any change of the order itself.
import { canChangeOrder } from '@tasty-desk/core/orders'
import type { Order } from '@tasty-desk/core/types'
import { onServer } from './conn'
import { account } from './data'
import { lock } from './lock'
import { ticketOpen } from './nav'
import { openChange, orderSheet } from './orderSheet'
import { ui } from './state'
import { createStore } from './store'
import { orderPrice } from './ticket'

export interface Dragged {
  order: Order
  /** where it was let go */
  price: number
}
export const dragged = createStore<Dragged | null>(null)

export const dropDragged = () => {
  if (dragged.get()) dragged.set(null)
}

/** Let go at `price`. Back where it was is no change. */
export function dragOrder(order: Order, price: number) {
  if (price === orderPrice(order)) return dropDragged()
  dragged.set({ order, price })
}

/** The change is reviewed on the server at once; nothing is signed or sent before the person confirms it in its sheet. */
export function reviewDragged() {
  const d = dragged.get()
  if (d) openChange(d.order, d.price)
}

/** Whether `o`, as it is now, is still what was dragged: the same terms, and it can be changed. */
const same = (o: Order | undefined, was: Order) =>
  !!o && canChangeOrder(o) && orderPrice(o) === orderPrice(was) && o.stopTrigger === was.stopTrigger && o.orderType === was.orderType

let sheet = orderSheet.get()
orderSheet.subscribe(() => {
  const [before, now] = [sheet, (sheet = orderSheet.get())]
  const d = dragged.get()
  if (d && now !== before && !(now?.kind === 'change' && now.order === d.order && now.price === d.price)) dropDragged()
})
account.subscribe(() => {
  const d = dragged.get()
  // its sheet says itself what became of the order
  if (d && !orderSheet.get() && !same(account.get()?.orders.find((o) => o.id === d.order.id && o.accountNumber === d.order.accountNumber), d.order)) dropDragged()
})
let shown = ui.get()
ui.subscribe(() => {
  const was = shown
  shown = ui.get()
  if (shown.symbol !== was.symbol || shown.tab !== was.tab || shown.chartFullscreen !== was.chartFullscreen) dropDragged()
})
ticketOpen.subscribe(() => ticketOpen.get() && dropDragged())
lock.subscribe(() => lock.get().locked && dropDragged())
onServer('left', dropDragged)

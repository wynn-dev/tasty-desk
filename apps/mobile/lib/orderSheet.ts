// The one sheet that changes or cancels a working order. What it is about, its
// review and its answer are the app's: whatever a fold, a turn or another tab
// does to the screen it was opened from, it is there as it was.
import { keepAnswer } from './answers'
import { conn, onServer } from './conn'
import { tradeGate } from './gate'
import { cancelPhase, changePhase, editCancel, editChange, reviewCancel, reviewChange, type CancelTarget } from './orders'
import { createStore } from './store'
import type { Order } from '@tasty-desk/core/types'

export type OrderSheet =
  | { kind: 'cancel'; target: CancelTarget }
  /** `price`: where its line was dragged to */
  | { kind: 'change'; order: Order; price?: number }

export const orderSheet = createStore<OrderSheet | null>(null)

/** A confirmed action holds its sheet until it is answered. */
const sending = () => cancelPhase.get().kind === 'sending' || changePhase.get().kind === 'sending'

/** Show what a cancel of this target ends, as the server lists it. */
export function openCancel(target: CancelTarget) {
  if (sending()) return
  editChange()
  void reviewCancel(target)
  orderSheet.set({ kind: 'cancel', target })
}

/** Ask for a new price of a working order; one its line was dragged to is reviewed at once. */
export function openChange(order: Order, price?: number) {
  if (sending()) return
  editCancel()
  editChange()
  if (price !== undefined && tradeGate(conn.get()).canPreview) void reviewChange(order, price)
  orderSheet.set({ kind: 'change', order, price })
}

/** The person closed it: a review that was not confirmed is forgotten. */
export function closeOrderSheet() {
  if (sending()) return
  editChange()
  editCancel()
  orderSheet.set(null)
}

/** It went as asked, so its sheet closes by itself. What came of it is seen where it was opened from, and told anywhere else while that is off the screen. */
export function closeAnswered() {
  const s = orderSheet.get()
  const p = (s?.kind === 'cancel' ? cancelPhase : changePhase).get()
  if (s && p.kind === 'sent') keepAnswer(p, p, s.kind === 'change' && s.price !== undefined ? 'chart' : 'orders')
  closeOrderSheet()
}

onServer('left', () => orderSheet.set(null))

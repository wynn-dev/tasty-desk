// The one sheet that changes or cancels a working order, or closes a position. What it is about, its
// review and its answer are the app's: whatever a fold, a turn or another tab
// does to the screen it was opened from, it is there as it was.
import { keepAnswer, sheetSeen } from './answers'
import type { CloseTarget } from './closePosition'
import { conn, onServer } from './conn'
import { tradeGate } from './gate'
import { cancelPhase, changePhase, closePhase, editCancel, editChange, editClose, reviewCancel, reviewChange, reviewClose, type CancelTarget } from './orders'
import { createStore } from './store'
import type { Order } from '@tasty-desk/core/types'

export type OrderSheet =
  /** `from`: the order it was opened from, while it lists that one's bracket instead */
  | { kind: 'cancel'; target: CancelTarget; from?: string }
  /** `price`: where its line was dragged to */
  | { kind: 'change'; order: Order; price?: number }
  | { kind: 'close'; target: CloseTarget }

export const orderSheet = createStore<OrderSheet | null>(null)

/** A confirmed action holds its sheet until it is answered. */
const PHASES = { cancel: cancelPhase, change: changePhase, close: closePhase }
const sending = () => Object.values(PHASES).some((p) => p.get().kind === 'sending')

function open(s: OrderSheet) {
  if (orderSheet.get()) sheetSeen()
  orderSheet.set(s)
}

/** Show what a cancel of this target ends, as the server lists it. From the sheet of another one that list is dropped, and this one takes a review and a signature of its own. */
export function openCancel(target: CancelTarget, from?: string) {
  if (sending()) return
  editChange()
  editClose()
  void reviewCancel(target)
  open({ kind: 'cancel', target, ...(from ? { from } : null) })
}

/** Ask for a new price of a working order; one its line was dragged to is reviewed at once. */
export function openChange(order: Order, price?: number) {
  if (sending()) return
  editCancel()
  editChange()
  editClose()
  if (price !== undefined && tradeGate(conn.get()).canPreview) void reviewChange(order, price)
  open({ kind: 'change', order, price })
}

/** Review the one order that ends this position. */
export function openClose(target: CloseTarget) {
  if (sending()) return
  editChange()
  editCancel()
  void reviewClose(target)
  open({ kind: 'close', target })
}

/** The person closed it: a review that was not confirmed is forgotten. */
export function closeOrderSheet() {
  if (sending()) return
  sheetSeen()
  editChange()
  editCancel()
  editClose()
  orderSheet.set(null)
}

/** It went as asked, so its sheet closes by itself, and a notice says what was done (app/Answers.tsx). */
export function closeAnswered() {
  const p = PHASES[orderSheet.get()?.kind ?? 'change'].get()
  if (p.kind === 'sent') keepAnswer(p, p)
  closeOrderSheet()
}

onServer('left', () => orderSheet.set(null))

// The one sheet that changes or cancels a working order, or closes a position. What it is about, its
// review and its answer are the app's: whatever a fold, a turn or another tab
// does to the screen it was opened from, it is there as it was.
import { One } from 'one'
import { SEEN_MS, keepAnswer, sheetSeen } from './answers'
import type { CloseTarget } from './closePosition'
import { conn, onServer } from './conn'
import { tradeGate } from './gate'
import { sendSeen } from './intents'
import { lock } from './lock'
import { cancelPhase, changePhase, closePhase, editCancel, editChange, editClose, reviewCancel, reviewChange, reviewClose, type CancelTarget } from './orders'
import { createStore } from './store'
import type { Order } from '@tasty-desk/core/types'
import type { Phase } from './ticketMachine'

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

/** The screen folded, turned or was laid out anew since the sheet opened: the order it is about can be anywhere now, also out of view. */
let moved = false
/** What came of the last one, and when its sheet closed. */
let closed: { p: Phase; at: number } | undefined
/** Nobody is looking at the screen. */
const away = () => lock.get().locked || One.AppState.current() === 'background'
const tell = (p: Phase | undefined) => p?.kind === 'sent' && keepAnswer(p, p)
export function screenMoved() {
  moved = true
  // while the sheet was closing: nobody has seen the order after it
  if (closed && Date.now() - closed.at < SEEN_MS) tell(closed.p)
  closed = undefined
}
function open(s: OrderSheet) {
  // from the sheet of another, the screen under it is still the one that one was opened on
  if (!orderSheet.get()) moved = false
  else sheetSeen()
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

/**
 * It went as asked, so its sheet closes by itself. On the screen it was opened
 * on, the order shows the rest. If that has moved, or nobody was looking, what
 * came of it is told until it is closed. A position's row says nothing of its
 * close, so that is always told.
 */
export function closeAnswered() {
  const kind = orderSheet.get()?.kind ?? 'change'
  const p = PHASES[kind].get()
  if (kind === 'close' || moved || away()) tell(p)
  else {
    const last = (closed = { p, at: Date.now() })
    setTimeout(() => {
      if (closed === last && !away() && p.kind === 'sent') sendSeen(p.intent.id, false)
    }, SEEN_MS)
  }
  closeOrderSheet()
}

onServer('left', () => {
  closed = undefined
  orderSheet.set(null)
})

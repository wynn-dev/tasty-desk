// What became of a confirmed order, change or cancel, until it was seen. The
// screen it was made on shows it: the ticket, the order's row, its line on the
// chart. A fold, a turn, another tab or a new order can take that off the
// screen first, so the app keeps it here (app/Answers.tsx).
import type { OrderIntent } from '@tasty-desk/core/types'
import { failed, sendSeen } from './intents'
import { signedWords } from './orderFlow'
import { createStore } from './store'
import type { Phase } from './ticketMachine'

export interface Answer {
  /** the order in the words that were signed */
  words: string
  intent: OrderIntent
  /** why nothing went out; else what became of it is the intent's to say */
  notSent?: string
  /** the open sheet of a change or a cancel says it */
  sheet?: true
}

export const unseen = createStore<readonly Answer[]>([])
/** The ticket is on the screen. */
export const ticketShown = createStore(false)
/** How many sheets are open: nobody reads what is under one. */
export const covered = createStore(0)
export function cover(): () => void {
  covered.set((n) => n + 1)
  return () => covered.set((n) => n - 1)
}

/** On screen this long, it was seen: less can be the last moment of a screen being folded away. */
export const SEEN_MS = 1000

const reasons = (p: Extract<Phase, { kind: 'failed' }>) => p.messages.join(' · ')

/** The action `sent` was confirmed, and `p` is what came of it. `sheet`: on a sheet, which stays open only to say that it failed. */
export function keepAnswer(sent: { label: string; intent: OrderIntent }, p: Phase, sheet = false) {
  const why = p.kind === 'failed' ? reasons(p) : p.kind === 'reviewed' ? p.note : undefined
  if (p.kind === 'sent' ? sheet && !failed(p.intent) : !why) return
  const a: Answer = { words: signedWords(sent), intent: p.kind === 'sent' ? p.intent : sent.intent, ...(why ? { notSent: why } : {}), ...(sheet ? { sheet } : {}) }
  unseen.set((l) => [...l.filter((x) => x.intent.id !== a.intent.id), a])
}

/** Told, and not only here: what is saved of it for the next start goes too. */
export function answerSeen(id: string) {
  const a = unseen.get().find((x) => x.intent.id === id)
  if (a) unseen.set((l) => l.filter((x) => x !== a))
  sendSeen(id, !!a?.notSent)
}

/** The person goes on from what the sheet says, or closes it. */
export function sheetSeen() {
  for (const a of unseen.get()) if (a.sheet) answerSeen(a.intent.id)
}
/** The sheet is on the screen, where somebody sees it. Returns what to do when that changes. */
export function showInSheet(): () => void {
  const seen = setTimeout(sheetSeen, SEEN_MS)
  return () => clearTimeout(seen)
}

/** The ticket says it itself. */
export const inTicket = (a: Answer, p: Phase) =>
  p.kind === 'failed' ? a.notSent === reasons(p) : (p.kind === 'sent' || (p.kind === 'reviewed' && !!p.note)) && p.intent.id === a.intent.id
const said = (p: Phase) => unseen.get().find((a) => inTicket(a, p))?.intent.id

/** The ticket is on the screen and says `p`; `visible`: to somebody. Returns what to do when that changes. */
export function showInTicket(p: Phase, visible = true): () => void {
  ticketShown.set(true)
  const id = visible ? said(p) : undefined
  const seen = id ? setTimeout(() => answerSeen(id), SEEN_MS) : undefined
  return () => {
    clearTimeout(seen)
    ticketShown.set(false)
  }
}

/** The person goes on from what the ticket says: seen, if it was on the screen. */
export function goOn(p: Phase) {
  const id = ticketShown.get() ? said(p) : undefined
  if (id) answerSeen(id)
}

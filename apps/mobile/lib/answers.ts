// What became of a confirmed order, change or cancel, until it was seen. The
// screen it was made on shows it: the ticket, the order's row, its line on the
// chart. A fold, a turn, another tab or a new order can take that off the
// screen first, so the app keeps it here (app/Answers.tsx).
import type { OrderIntent } from '@tasty-desk/core/types'
import { signedWords } from './orderFlow'
import { createStore } from './store'
import type { Phase } from './ticketMachine'

/** Where the result of a change or a cancel is seen once its sheet has closed by itself: in the order's row, or by its line. */
export type Place = 'orders' | 'chart'

export interface Answer {
  /** the order in the words that were signed */
  words: string
  intent: OrderIntent
  /** why nothing went out; else what became of it is the intent's to say */
  notSent?: string
  /** none: the ticket */
  place?: Place
}

export const unseen = createStore<readonly Answer[]>([])
/** The ticket is on the screen. */
export const ticketShown = createStore(false)
/** How many of each are on the screen. */
export const placesShown = createStore<Readonly<Record<Place, number>>>({ orders: 0, chart: 0 })
/** How many sheets are open: nobody reads what is under one. */
export const covered = createStore(0)
export function cover(): () => void {
  covered.set((n) => n + 1)
  return () => covered.set((n) => n - 1)
}

/** On screen this long, it was seen: less can be the last moment of a screen being folded away. */
export const SEEN_MS = 1000

const reasons = (p: Extract<Phase, { kind: 'failed' }>) => p.messages.join(' · ')

/** The action `sent` was confirmed, and `p` is what came of it. */
export function keepAnswer(sent: { label: string; intent: OrderIntent }, p: Phase, place?: Place) {
  const why = p.kind === 'failed' ? reasons(p) : p.kind === 'reviewed' ? p.note : undefined
  if (p.kind !== 'sent' && !why) return
  const a: Answer = { words: signedWords(sent), intent: p.kind === 'sent' ? p.intent : sent.intent, ...(why ? { notSent: why } : {}), ...(place ? { place } : {}) }
  unseen.set((l) => [...l.filter((x) => x.intent.id !== a.intent.id), a])
}

export function answerSeen(id: string) {
  unseen.set((l) => (l.some((a) => a.intent.id === id) ? l.filter((a) => a.intent.id !== id) : l))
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

/** `place` is on the screen; `visible`: to somebody. Returns what to do when that changes. */
export function showInPlace(place: Place, visible = true): () => void {
  const count = (by: number) => placesShown.set((s) => ({ ...s, [place]: s[place] + by }))
  count(1)
  const ids = visible ? unseen.get().flatMap((a) => (a.place === place ? [a.intent.id] : [])) : []
  const seen = ids.length ? setTimeout(() => ids.forEach(answerSeen), SEEN_MS) : undefined
  return () => {
    clearTimeout(seen)
    count(-1)
  }
}

/** The person goes on from what the ticket says: seen, if it was on the screen. */
export function goOn(p: Phase) {
  const id = ticketShown.get() ? said(p) : undefined
  if (id) answerSeen(id)
}

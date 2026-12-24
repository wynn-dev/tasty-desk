// The brackets this phone sent, for as long as one of them can lose an exit. An
// entry that filled is only protected by the exits that still work, so one that
// is gone is told on every screen and on the bracket's orders until it is
// dismissed, also offline and after a restart: what is said is saved here.
// When an exit is gone, and the words for it, are packages/core/src/brackets.ts;
// lib/orders.ts looks at it after every report that may say so.
import { sameNotice, type BracketExits, type BracketFacts, type ExitName, type LostExit } from '@tasty-desk/core/brackets'
import type { Env, Order, OrderIntent } from '@tasty-desk/core/types'
import { readJson, writeJson } from './persist'
import { createStore } from './store'

type BracketRecord = Pick<OrderIntent, 'id' | 'accountNumber' | 'env' | 'operation' | 'outcome' | 'updatedAt' | 'request' | 'broker'>

export interface SentBracket {
  /** its intent */
  id: string
  serverId: string
  env: Env
  accountNumber: string
  /** what is known of its orders beside its own record, which the server and the account forget */
  facts?: BracketFacts
  /** the last its server said of it, which drops its record after 90 days, whatever still works */
  record?: BracketRecord
  /** the exits it lost, not dismissed yet */
  lost: LostExit[]
  /** those whose loss was dismissed, with the orders that had ended by then: another one is news */
  seen: Partial<Record<ExitName, string[]>>
  /** since when nothing of it works any more, without a fill */
  endedAt?: number
}

const KEY = 'td.brackets'
const FORGET_MS = 30 * 24 * 3600_000

const readable = (raw: unknown): SentBracket[] =>
  (Array.isArray(raw) ? raw : []).filter((b) => b && [b.id, b.serverId, b.env, b.accountNumber].every((x) => typeof x === 'string') && Array.isArray(b.lost) && b.seen && typeof b.seen === 'object')

export const brackets = createStore<SentBracket[]>(readable(readJson(KEY)))

/** Saved at once, like the sends (lib/sent.ts). */
export function saveBrackets(next: SentBracket[]) {
  const now = brackets.get()
  if (next.length === now.length && next.every((b, n) => b === now[n])) return
  brackets.set(next)
  writeJson(KEY, next)
}

export const followBracket = (b: Pick<SentBracket, 'id' | 'serverId' | 'env' | 'accountNumber'>) => saveBrackets([...brackets.get().filter((x) => x.id !== b.id), { ...b, lost: [], seen: {} }])
export const isFollowed = (id: string) => brackets.get().some((b) => b.id === id)
export const dropBracket = (id: string) => saveBrackets(brackets.get().filter((b) => b.id !== id))

/**
 * `b`, by what is known of its exits now; undefined: none can be lost any more.
 * The same rule as the desktop's (`followed` in its uncertain.ts). While more is
 * about to be heard nothing new is said. What was said stays, whatever came
 * since, until it is dismissed, an order of that exit works again or an exit
 * filled in full. One that ended without a fill is kept
 * for 30 days, because a fill can be reported late.
 */
export function judged(b: SentBracket, x: BracketExits, now = Date.now()): SentBracket | undefined {
  const said = (l: LostExit) => b.lost.some((y) => sameNotice(y, l))
  const seen = (l: LostExit) => !!b.seen[l.exit] && l.ended.every((id) => b.seen[l.exit]!.includes(id))
  const lost = [...x.lost.filter((l) => said(l) || (!x.wait && !seen(l))), ...x.excused.filter(said)]
  const over = x.over && !x.wait && !lost.length
  const endedAt = over && !x.filled ? (b.endedAt ?? now) : undefined
  if (over && (x.filled || now - endedAt! > FORGET_MS)) return undefined
  const next = { ...b, facts: x.facts, lost, endedAt }
  return JSON.stringify([next.facts, lost, endedAt]) === JSON.stringify([b.facts, b.lost, b.endedAt]) ? b : next
}

/** `b`, with what its server says of it now. */
export function recorded(b: SentBracket, { id, accountNumber, env, operation, outcome, updatedAt, request, broker }: BracketRecord): SentBracket {
  const record = { id, accountNumber, env, operation, outcome, updatedAt, request, broker }
  return JSON.stringify(record) === JSON.stringify(b.record) ? b : { ...b, record }
}

/** Whether the account still lists an order of `b`. */
export const listedOf = (b: SentBracket, orders: readonly Order[]) => {
  const { complexOrderId, orders: own = [] } = b.record?.broker ?? {}
  return orders.some((o) => (!!complexOrderId && o.complexOrderId === complexOrderId) || own.some((x) => x.id === o.id))
}

/** This loss was seen, as it was said then. */
export const dismissLost = (id: string, l: LostExit) => saveBrackets(brackets.get().map((b) => (b.id === id ? { ...b, lost: b.lost.filter((x) => x.exit !== l.exit || x.ended.some((id) => !l.ended.includes(id))), seen: { ...b.seen, [l.exit]: l.ended } } : b)))

/** What the row of an order says of the exits its bracket lost: "No stop loss working · #1000000". */
export const lostOf = (list: SentBracket[], o: Order) =>
  list.filter((b) => b.accountNumber === o.accountNumber).flatMap((b) => b.lost.filter((l) => !!l.complexOrderId && l.complexOrderId === o.complexOrderId).map((l) => l.brief))

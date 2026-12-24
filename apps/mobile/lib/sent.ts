// The order actions this phone signed and sent, by id only: which server has
// them, live or simulator, and the device the phone was to it then. Saved
// right before each one leaves and kept until its result is known, and seen when
// it is not simply what was asked for, so that a force quit, pairing again and a
// time with another server lose none.
// Only ever used to ask that server what became of them (lib/orders.ts):
// nothing is sent from this list, and no terms or keys are in it.
import type { Env } from '@tasty-desk/core/types'
import { readJson, writeJson } from './persist'
import { createStore } from './store'

export interface SentAction {
  id: string
  serverId: string
  env: Env
  deviceId: string
  sentAt: number
  /** when nothing was left to wait for or to see; see `keptSend` */
  settledAt?: number
  /** why it certainly never went out, while its server still has only the review */
  notSent?: string
  /** what was known of it when its owner last saw or closed that; see `untold` */
  told?: string
}

const KEY = 'td.sent'
const KEEP = 100

const readable = (raw: unknown): SentAction[] =>
  (Array.isArray(raw) ? raw : []).filter((a) => a && [a.id, a.serverId, a.env, a.deviceId].every((x) => typeof x === 'string') && Number.isFinite(a.sentAt))

export const sent = createStore<SentAction[]>(readable(readJson(KEY)))

/** Sent since the app started or last connected to another server: the screen it was sent from says what is going on. */
const here = new Set<string>()

/** What this server can be asked about: it says of another environment's intents that it has none. */
export const sentTo = <A extends Pick<SentAction, 'serverId' | 'env'>>(list: A[], serverId: string | undefined, env: string | undefined) => list.filter((a) => a.serverId === serverId && a.env === env)

/** Saved at once, not when the store tells its listeners. The newest settled ones are kept, and every one still waited for. */
export function saveSent(list: SentAction[]) {
  if (list === sent.get()) return
  const settled = list.filter((a) => a.settledAt).sort((a, b) => a.sentAt - b.sentAt)
  const surplus = settled.slice(0, -KEEP)
  sent.set(list.filter((a) => !surplus.includes(a)))
  writeJson(KEY, sent.get())
}

export function noteSent(a: SentAction) {
  here.add(a.id)
  saveSent([...sent.get().filter((x) => x.id !== a.id), a])
}
/** The server turned it away: nothing went out, whatever else it says of the review. */
export const noteNotSent = (id: string, notSent: string) => saveSent(sent.get().map((a) => (a.id === id ? { ...a, notSent } : a)))
/** Its owner has seen, or closed, what is known of it now. */
export const noteTold = (id: string, told: string) => saveSent(sent.get().map((a) => (a.id === id ? { ...a, told } : a)))
export const dropSent = (id: string) => saveSent(sent.get().filter((a) => a.id !== id))

const sentAs = (id: string) => sent.get().find((a) => a.id === id)
export const isSent = (id: string) => !!sentAs(id)
/** Sent, and since then the app was closed or left that server: no screen follows it any more. */
export const sentEarlier = (id: string) => !here.has(id) && isSent(id)
/** What was already known of it then: that it went out, or why it did not. */
export const heardEarlier = (id: string) => (here.has(id) ? undefined : sentAs(id))
export const leaveSent = () => here.clear()

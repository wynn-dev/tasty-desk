// The order actions this phone signed and sent, by id only: which server has
// them, live or simulator, and the device the phone was to it then. Saved
// right before each one leaves and kept until its result is known and seen, so
// that a force quit, pairing again and a time with another server lose none.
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
}

const KEY = 'td.sent'
const KEEP = 100

const readable = (raw: unknown): SentAction[] =>
  (Array.isArray(raw) ? raw : []).filter((a) => a && [a.id, a.serverId, a.env, a.deviceId].every((x) => typeof x === 'string') && Number.isFinite(a.sentAt))

export const sent = createStore<SentAction[]>(readable(readJson(KEY)))

/** Sent since the app started or last connected to another server: the screen it was sent from says what is going on. */
const here = new Set<string>()

/** Saved at once, not when the store tells its listeners. When there are too many, the oldest settled ones go first. */
export function saveSent(list: SentAction[]) {
  if (list === sent.get()) return
  const surplus = [...list].sort((a, b) => Number(!!b.settledAt) - Number(!!a.settledAt) || a.sentAt - b.sentAt).slice(0, Math.max(0, list.length - KEEP))
  sent.set(list.filter((a) => !surplus.includes(a)))
  writeJson(KEY, sent.get())
}

export function noteSent(a: SentAction) {
  here.add(a.id)
  saveSent([...sent.get().filter((x) => x.id !== a.id), a])
}
export const dropSent = (id: string) => saveSent(sent.get().filter((a) => a.id !== id))

export const isSent = (id: string) => sent.get().some((a) => a.id === id)
/** Sent, and since then the app was closed or left that server: no screen follows it any more. */
export const sentEarlier = (id: string) => !here.has(id) && isSent(id)
export const leaveSent = () => here.clear()

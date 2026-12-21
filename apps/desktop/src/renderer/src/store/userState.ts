import type { UserStateEntry } from '@shared/desktop'
import { tasty } from '../api'

// The server's user state (shared by the owner's devices), mirrored in this
// window: read synchronously, written through main (which tells the other
// windows and the server), and updated live when another device writes.

const values = new Map<string, unknown>()
const listeners = new Map<string, Set<(v: unknown) => void>>()

export function initUserState(entries: UserStateEntry[]) {
  for (const e of entries) if (!e.deleted) values.set(e.key, e.value)
  tasty.on('userState', (e) => {
    if (e.deleted) values.delete(e.key)
    else values.set(e.key, e.value)
    for (const cb of listeners.get(e.key) ?? []) cb(e.deleted ? undefined : e.value)
  })
}

export function getUserState<T>(key: string): T | undefined {
  return values.get(key) as T | undefined
}

/** `undefined` deletes the key. */
export function setUserState(key: string, value: unknown) {
  if (value === undefined) values.delete(key)
  else values.set(key, value)
  tasty.setUserState(key, value === undefined ? null : value)
}

/** Another window or device changed `key`. */
export function onUserState(key: string, cb: (v: unknown) => void): () => void {
  let set = listeners.get(key)
  if (!set) listeners.set(key, (set = new Set()))
  set.add(cb)
  return () => {
    set!.delete(cb)
    if (!set!.size) listeners.delete(key)
  }
}

/** Keys allow letters, digits and ._:/- (see PROTOCOL.md). */
export const userStateKey = (prefix: string, name: string) => `${prefix}/${name.replace(/[^A-Za-z0-9._:/-]/g, '_')}`.slice(0, 128)

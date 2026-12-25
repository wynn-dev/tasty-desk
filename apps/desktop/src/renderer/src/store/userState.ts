import type { UserStateEntry } from '@shared/desktop'
import { tasty } from '../api'

// The server's user state (shared by the owner's devices), mirrored in this
// window: read synchronously, written through main (which tells the other
// windows and the server), and updated live when another device writes.

const values = new Map<string, unknown>()
const listeners = new Map<string, Set<(v: unknown) => void>>()

export function applyUserState(e: UserStateEntry) {
  if (e.deleted) values.delete(e.key)
  else values.set(e.key, e.value)
  for (const cb of listeners.get(e.key) ?? []) cb(e.deleted ? undefined : e.value)
}

export function getUserState<T>(key: string): T | undefined {
  return values.get(key) as T | undefined
}

/** `undefined` deletes the key. `from`: the writer's own listener; given, this window's others hear of it too. */
export function setUserState(key: string, value: unknown, source?: unknown, from?: (v: unknown) => void) {
  if (value === undefined) values.delete(key)
  else values.set(key, value)
  tasty.setUserState(key, value === undefined ? null : value, source)
  if (from) for (const cb of listeners.get(key) ?? []) if (cb !== from) cb(value)
}

/** Another window, device or panel changed `key`. */
export function onUserState(key: string, cb: (v: unknown) => void): () => void {
  let set = listeners.get(key)
  if (!set) listeners.set(key, (set = new Set()))
  set.add(cb)
  return () => {
    set!.delete(cb)
    if (!set!.size) listeners.delete(key)
  }
}

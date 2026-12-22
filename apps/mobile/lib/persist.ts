// Synchronous persistence through One.Storage (a crash-safe log on iOS, read
// on the first call), so the first frame can render the last known state.
import { One } from 'one'
import { TEST_HOOKS } from './hooks'

/**
 * The stored name of a key. A build with test hooks keeps its own state
 * (pairing, trade key, cache): both builds share a bundle id, so one installed
 * over the other must find nothing of it.
 */
export const stored = (key: string) => (TEST_HOOKS ? `test.${key}` : key)

export function readJson<T>(key: string): T | undefined {
  try {
    const raw = One.Storage.getItem(stored(key))
    return raw ? (JSON.parse(raw) as T) : undefined
  } catch {
    return undefined
  }
}

export function writeJson(key: string, value: unknown) {
  try {
    if (value === undefined) One.Storage.removeItem(stored(key))
    else One.Storage.setItem(stored(key), JSON.stringify(value))
  } catch (e) {
    console.warn(`could not save ${key}`, e)
  }
}

export function removeKey(key: string) {
  try {
    One.Storage.removeItem(stored(key))
  } catch {
    /* ignore */
  }
}

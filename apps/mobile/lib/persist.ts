// Synchronous persistence through One.Storage (a crash-safe log on iOS, read
// on the first call), so the first frame can render the last known state.
import { One } from 'one'

export function readJson<T>(key: string): T | undefined {
  try {
    const raw = One.Storage.getItem(key)
    return raw ? (JSON.parse(raw) as T) : undefined
  } catch {
    return undefined
  }
}

export function writeJson(key: string, value: unknown) {
  try {
    if (value === undefined) One.Storage.removeItem(key)
    else One.Storage.setItem(key, JSON.stringify(value))
  } catch (e) {
    console.warn(`could not save ${key}`, e)
  }
}

export function removeKey(key: string) {
  try {
    One.Storage.removeItem(key)
  } catch {
    /* ignore */
  }
}

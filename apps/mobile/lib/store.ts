// A minimal external store. Snapshots are immutable values, so
// useSyncExternalStore sees every change (One's AOT bundle memoizes render-time
// reads of mutable module state; see spikes/one-desktop/REPORT.md issue 3).
//
// Listeners run in a microtask, never synchronously inside the caller: a
// store notification that re-renders inside a pointer handler silently ends
// that handler in One 3.18 (REPORT.md issue 1).
import { useSyncExternalStore } from 'react'

export interface Store<T> {
  get(): T
  set(next: T | ((prev: T) => T)): void
  subscribe(listener: () => void): () => void
}

export function createStore<T>(initial: T): Store<T> {
  let state = initial
  const listeners = new Set<() => void>()
  let queued = false
  const flush = () => {
    queued = false
    for (const l of [...listeners]) {
      try {
        l()
      } catch (e) {
        console.error('store listener failed', e)
      }
    }
  }
  return {
    get: () => state,
    set(next) {
      const value = typeof next === 'function' ? (next as (p: T) => T)(state) : next
      if (Object.is(value, state)) return
      state = value
      if (!queued) {
        queued = true
        queueMicrotask(flush)
      }
    },
    subscribe(l) {
      listeners.add(l)
      return () => listeners.delete(l)
    }
  }
}

/** Read a store in React. `select` must return a stable value (a field, not a new object). */
export function useStore<T, S = T>(store: Store<T>, select?: (s: T) => S): S {
  return useSyncExternalStore(store.subscribe, () => (select ? select(store.get()) : (store.get() as unknown as S)))
}

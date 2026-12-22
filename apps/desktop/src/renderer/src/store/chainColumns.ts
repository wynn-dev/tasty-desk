import { useSyncExternalStore } from 'react'
import { normalizeChainColumns, type ChainColumnId } from '@shared/options'
import { getUserState, onUserState, setUserState } from './userState'

// The option chain's columns: one choice for every chain panel, remembered on
// the server like the other user state. (The phone keeps its own.)

const KEY = 'chain/columns'
const listeners = new Set<() => void>()
let current: ChainColumnId[] | undefined
let wired = false

const changed = () => {
  current = undefined
  for (const l of listeners) l()
}

function subscribe(l: () => void) {
  if (!wired) {
    wired = true
    onUserState(KEY, changed)
  }
  listeners.add(l)
  return () => {
    listeners.delete(l)
  }
}

const read = () => (current ??= normalizeChainColumns(getUserState(KEY)))

/** The chosen columns, outermost first; the same array until the choice changes. */
export const useChainColumns = () => useSyncExternalStore(subscribe, read)

/** `undefined` goes back to the default columns. */
export function setChainColumns(ids: readonly ChainColumnId[] | undefined) {
  setUserState(KEY, ids && normalizeChainColumns(ids))
  changed()
}

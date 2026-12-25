import { useSyncExternalStore } from 'react'
import { normalizeChainColumns } from '@shared/options'
import { normalizePositionColumns } from '../panels/positionColumns'
import { normalizeWatchlistColumns } from '../panels/watchlistLayout'
import { getUserState, onUserState, setUserState } from './userState'

// Which columns a table shows: one choice for all its panels in every window,
// remembered on the server like the other user state. (The phone keeps its own.)

function columnChoice<Id extends string>(key: string, normalize: (saved: unknown) => Id[]) {
  const listeners = new Set<() => void>()
  let current: Id[] | undefined
  let wired = false

  const changed = () => {
    current = undefined
    for (const l of listeners) l()
  }
  const subscribe = (l: () => void) => {
    if (!wired) {
      wired = true
      onUserState(key, changed)
    }
    listeners.add(l)
    return () => {
      listeners.delete(l)
    }
  }
  const read = () => (current ??= normalize(getUserState(key)))

  return {
    /** The chosen columns in display order; the same array until the choice changes. */
    use: () => useSyncExternalStore(subscribe, read),
    get: read,
    /** `undefined` goes back to the default columns. They are saved as a choice: a deletion made offline is lost when the app quits. */
    set: (ids: readonly Id[] | undefined) => {
      setUserState(key, normalize(ids))
      changed()
    }
  }
}

export const chainColumns = columnChoice('chain/columns', normalizeChainColumns)
export const positionColumns = columnChoice('positions/columns', normalizePositionColumns)
export const watchlistColumns = columnChoice('watchlist/columns', normalizeWatchlistColumns)

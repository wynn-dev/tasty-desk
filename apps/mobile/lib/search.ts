// The Search tab's field. Its bar is the tab's own (routes/(tabs)/search/_layout.tsx) and stays
// while the screen beneath it is paused, so what it says is kept here.
import type { Match } from '../app/SymbolSearch'
import { onServer } from './conn'
import { SearchRest } from './searchRest'
import { createStore } from './store'

export const search = createStore({
  query: '',
  /** counts the keyboard's search key */
  submit: 0
})

/** The last results, for whoever comes back to them: they are there at once, as they were. */
export const found: { last: { q: string; rows: Match[] } | null } = { last: null }

onServer('left', () => {
  search.set({ query: '', submit: 0 })
  found.last = null
})

type Commands = Record<'focus' | 'blur' | 'clearText' | 'cancelSearch', () => void> & { setText(text: string): void; toggleCancelButton(show: boolean): void }

export const searchBar: { current: Commands | null } = { current: null }

/**
 * Whoever opens an empty search wants to type, and the system's search tab brings the keyboard up.
 * One with results on it is there to be read, as in Apple's Photos: no keyboard until the field is tapped.
 */
export const searchLeft = () => void SearchRest?.update(!!search.get().query)
export const searchShown = () => void SearchRest?.update(false)

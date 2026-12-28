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
  covered = false
  searchLeft()
})

type Commands = Record<'focus' | 'blur' | 'clearText' | 'cancelSearch', () => void> & { setText(text: string): void; toggleCancelButton(show: boolean): void }

export const searchBar: { current: Commands | null } = { current: null }

/**
 * Whoever opens an empty search wants to type, and the system's search tab brings the keyboard up.
 * One with results on it is there to be read, as in Apple's Photos: no keyboard until the field is tapped.
 */
let tab: 'away' | 'opening' | 'here' = 'away'
let covered = false
const rest = () => void SearchRest?.update(covered || (tab === 'away' && !!search.get().query))

export function searchLeft() {
  tab = 'away'
  rest()
}
export function searchShown() {
  tab = search.get().query ? 'here' : 'opening'
  rest()
}

export function focusSearch() {
  if (tab !== 'opening' || covered || !searchBar.current) return
  tab = 'here'
  if (!search.get().query) searchBar.current.focus()
}

/** A panel takes the field's place. A sheet keeps the keyboard until iOS finishes dismissing it. */
export function coverSearch(ticket: boolean) {
  if (covered === ticket) return
  covered = ticket
  rest()
  if (!covered) focusSearch()
}

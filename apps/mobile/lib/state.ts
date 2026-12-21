// App-level UI state shared by every layout, so unfolding the Duo keeps the
// same symbol, tab, staged order and chart (the shells swap; this does not).
import type { Instrument } from '@tasty-desk/core/types'
import { readJson, writeJson } from './persist'
import { createStore } from './store'
import { emptyDraft, type TicketDraft } from './ticket'

export type Appearance = 'dark' | 'light' | 'system'
export type GridRenderer = 'auto' | 'text' | 'canvas'

export interface Settings {
  /** ask for Face ID / Touch ID when the app opens */
  lockOnOpen: boolean
  /** lock again after this many idle minutes (0 = never) */
  lockAfterMinutes: number
  appearance: Appearance
  haptics: boolean
  /** strikes shown on each side of the money */
  chainStrikes: number
  /** dense tables: 'auto' picks the faster renderer (see docs/PERFORMANCE.md) */
  grid: GridRenderer
}

const DEFAULTS: Settings = { lockOnOpen: true, lockAfterMinutes: 5, appearance: 'dark', haptics: true, chainStrikes: 12, grid: 'auto' }

export const settings = createStore<Settings>({ ...DEFAULTS, ...readJson<Partial<Settings>>('td.settings') })
settings.subscribe(() => writeJson('td.settings', settings.get()))

export type CompactTab = 'watch' | 'chart' | 'chain' | 'trade' | 'account'
export type SideTab = 'ticket' | 'chain' | 'positions' | 'orders'

export interface UiState {
  /** the symbol every panel follows */
  symbol: Instrument
  tab: CompactTab
  side: SideTab
  /** desk: watchlist width and chart share, as fractions of the window */
  deskSplit: [number, number]
  chartFullscreen: boolean
  watchlist: string
}

const SPY: Instrument = { symbol: 'SPY', instrumentType: 'Equity', streamerSymbol: 'SPY' }

export const ui = createStore<UiState>({
  symbol: SPY,
  tab: 'watch',
  side: 'ticket',
  deskSplit: [0.26, 0.47],
  watchlist: 'Main',
  ...readJson<Partial<UiState>>('td.ui'),
  // never restore into a full-screen chart
  chartFullscreen: false
})
let uiSave: ReturnType<typeof setTimeout> | null = null
ui.subscribe(() => {
  if (uiSave) return
  uiSave = setTimeout(() => {
    uiSave = null
    writeJson('td.ui', ui.get())
  }, 400)
})

export function selectSymbol(symbol: Instrument, tab?: CompactTab) {
  ui.set((s) => ({ ...s, symbol, tab: tab ?? s.tab }))
}

/** The staged order (ticket). Kept across layouts; not persisted across launches. */
export const ticket = createStore<TicketDraft>(emptyDraft())

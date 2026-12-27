// App-level UI state shared by every layout, so unfolding the Duo keeps the
// same symbol, tab, staged order and chart (the shells swap; this does not).
import { DEFAULT_CHAIN_COLUMNS, type ChainColumnId } from '@tasty-desk/core/options'
import type { Instrument } from '@tasty-desk/core/types'
import { PANES, type PaneSizes } from './layout'
import { knownTab, orderToShow, type Tab } from './nav'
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
  /** chain columns to show when they fit; this phone's own choice */
  chainColumns: readonly ChainColumnId[]
  /** dense tables: 'auto' picks the faster renderer (see docs/PERFORMANCE.md) */
  grid: GridRenderer
}

const DEFAULTS: Settings = { lockOnOpen: true, lockAfterMinutes: 5, appearance: 'dark', haptics: true, chainStrikes: 12, chainColumns: DEFAULT_CHAIN_COLUMNS, grid: 'auto' }

export const settings = createStore<Settings>({ ...DEFAULTS, ...readJson<Partial<Settings>>('td.settings') })
settings.subscribe(() => writeJson('td.settings', settings.get()))

/** the chain screen: strikes, or the volatility views */
export type ChainMode = 'chain' | 'vol'
export type VolViewId = 'smile' | 'term' | 'skew' | 'heatmap' | 'surface'
export type PortfolioPart = 'positions' | 'orders'

export interface UiState {
  /** the symbol every panel follows */
  symbol: Instrument
  /** the option of it that was tapped: what an empty ticket offers to trade. Its `streamerSymbol` is empty until the server has said it. */
  contract?: Instrument
  /** the tab that is up: the router follows it, and it the router (routes/(tabs)/_layout.tsx) */
  tab: Tab
  portfolio: PortfolioPart
  chainMode: ChainMode
  volView: VolViewId
  /** where the panes beside a chart were dragged to */
  panes: PaneSizes
  chartFullscreen: boolean
  watchlist: string
}

const SPY: Instrument = { symbol: 'SPY', instrumentType: 'Equity', streamerSymbol: 'SPY' }

const saved = readJson<Partial<UiState>>('td.ui')

export const ui = createStore<UiState>({
  symbol: SPY,
  portfolio: 'positions',
  chainMode: 'chain',
  volView: 'smile',
  watchlist: 'Main',
  ...saved,
  tab: knownTab(saved?.tab),
  panes: { ...PANES, ...saved?.panes },
  // a contract is for the moment it was tapped
  contract: undefined,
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

export function selectSymbol(symbol: Instrument, tab?: Tab) {
  ui.set((s) => ({ ...s, symbol, contract: undefined, tab: tab ?? s.tab }))
}

/** Portfolio with that order in view: what a notice about it opens. */
export function showOrder(order: { account: string; id: string }) {
  orderToShow.set(order)
  ui.set((s) => ({ ...s, tab: 'portfolio', portfolio: 'orders', chartFullscreen: false }))
}

/** The staged order (ticket). Kept across layouts; not persisted across launches. */
export const ticket = createStore<TicketDraft>(emptyDraft())

/**
 * MULTI-LEG: a tapped strike joins the staged order instead of taking its
 * place. It belongs to that order, so no screen holds it: it stays as it was
 * tapped until the order is sent or cleared (lib/orders.ts).
 */
export const multiLeg = createStore(false)

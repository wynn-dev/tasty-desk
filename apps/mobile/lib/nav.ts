// Where the app is: the system's tabs, and what any screen can open over them.
// The tabs are one table, so a name, an icon or their order changes here alone.
import { createStore } from './store'

export type Tab = 'chart' | 'options' | 'lists' | 'portfolio' | 'search'

/** `symbol`: of SF Symbols. */
export const TABS: readonly { id: Tab; title: string; symbol: string }[] = [
  { id: 'chart', title: 'Chart', symbol: 'chart.xyaxis.line' },
  { id: 'options', title: 'Options', symbol: 'square.split.2x1' },
  { id: 'lists', title: 'Lists', symbol: 'list.bullet' },
  { id: 'portfolio', title: 'Portfolio', symbol: 'briefcase' },
  { id: 'search', title: 'Search', symbol: 'magnifyingglass' }
]

/** Each tab's folder in routes/(tabs) has its name. */
export const pathOf = (tab: Tab) => `/${tab}` as const

/** The tab a path belongs to. Undefined for a route that is no tab's: a test's, or an outside link's. */
export const tabAt = (path: string): Tab | undefined => TABS.find((t) => path === `/${t.id}` || path.startsWith(`/${t.id}/`))?.id

/** A tab an earlier version kept by another name opens the chart. */
export const knownTab = (tab: unknown): Tab => TABS.find((t) => t.id === tab)?.id ?? 'chart'

/** The screen of a tab that is up, or was before a link of a test build came over it. */
export const stood = createStore<string | null>(null)

/** The ticket is out: a sheet, or beside a chart that is wide enough. */
export const ticketOpen = createStore(false)
export const openTicket = () => ticketOpen.set(true)
export const closeTicket = () => ticketOpen.set(false)

/**
 * The sheet that stands where the bar is, which makes way for it. The bar opens two over any tab: another symbol to
 * follow, and the followed one's quote. The indicators are the chart's own.
 */
export const barSheet = createStore<'find' | 'details' | 'indicators' | null>(null)

/** A screen asks something at its foot, where the notices stand: they make way, or they would cover its buttons. */
export const asking = createStore(false)

/** The order a notice named: Portfolio shows it, whichever account it is in, and sets this back to null. */
export const orderToShow = createStore<{ account: string; id: string } | null>(null)

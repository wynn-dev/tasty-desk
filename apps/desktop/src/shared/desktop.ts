// Types only the desktop app uses (main <-> renderer). Shared brokerage and
// protocol types live in @tasty-desk/core and @tasty-desk/protocol.
import type { UserStateEntry } from '@tasty-desk/protocol'
import type { AlertsView } from './alerts'
import type { Look } from './looks'
import type { NewsItem } from './orderNews'
import type { OrderResult } from './results'
import type { Updates } from './update'
import type { WatchlistsView } from './watchlists'
import type { AccountSnapshot, AgentSettings, ConnectionStatus, InstrumentType, LinkState, Quote, Settings, WindowInit } from './types'

export type { UserStateEntry }

/** A change to the agent settings. Of a list, only what is turned on or off: the rest stays as the server has it by then. */
export type AgentChange = Omit<Partial<AgentSettings>, 'accounts' | 'allowedInstrumentTypes'> & {
  accounts?: Record<string, boolean>
  allowedInstrumentTypes?: Partial<Record<InstrumentType, boolean>>
}

/** When orders need Touch ID: every send/change/cancel, or once per unlock. */
export type OrderAuthMode = 'every' | 'unlock'

export interface LockSettings {
  /** lock on launch, on sleep / screen lock, and after `idleMinutes` without input */
  enabled: boolean
  idleMinutes: number
  orderAuth: OrderAuthMode
}

export interface LockState {
  locked: boolean
  settings: LockSettings
  /** this Mac can show a Touch ID prompt (otherwise macOS asks for the account password) */
  touchId: boolean
  /** a prompt is on screen */
  authenticating: boolean
  /** why it locked: launch, idle, sleep, screen, manual */
  reason?: string
  /** last failed attempt */
  error?: string
}

/** Is what the windows show live, or from the cache written by the last session? */
export interface Freshness {
  live: boolean
  /** ms epoch of the data shown when not live */
  asOf?: number
}

/** Fills, rejections, ends and reached alerts told and not clicked yet, and whether they are told without a sound. */
export interface NewsState {
  items: NewsItem[]
  muted: boolean
}

/** Orders to bring into view, by the row each has in the Orders panel. */
export interface OrdersToShow {
  accountNumber: string
  orderIds: string[]
}

/** Everything a window needs for its first frame, in one IPC round trip. */
export interface BootState {
  status: ConnectionStatus
  settings: Settings
  look: Look
  account: AccountSnapshot
  link: LinkState
  /** last known quotes (cache or live), so rows have numbers before the socket is up */
  quotes: [string, Quote][]
  userState: UserStateEntry[]
  watchlists: WatchlistsView
  alerts: AlertsView
  freshness: Freshness
  lock: LockState
  /** what came of the orders, changes and cancels sent from this app */
  results: OrderResult[]
  news: NewsState
  /** an order action could not be written to disk, and still is not */
  unsaved: boolean
  updates: Updates
  /** a restart did not bring the new version: say so once */
  showUpdate: boolean
  /** e2e only: expose test handles in the renderer */
  testHooks: boolean
}

export interface DesktopInit extends WindowInit {
  boot: BootState
}

/** Startup timing marks a renderer reports (ms epoch). */
export type StartupMark = 'first-content' | 'first-live-quote'

export interface StartupTimes {
  /** ms epoch when the main process was created */
  launchedAt: number
  marks: Partial<Record<StartupMark | 'resume' | 'resume-live', number>>
}

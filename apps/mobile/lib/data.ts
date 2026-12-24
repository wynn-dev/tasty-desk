// Server-fed data: accounts, agent approvals, synced watchlists. Seeded from
// the launch cache so the first frame has content; replaced when live.
import { keepTakenOn } from '@tasty-desk/core/replaced'
import type { AccountSnapshot, AgentApproval, Instrument, Order, SyncedWatchlists, Watchlist, WatchItem } from '@tasty-desk/core/types'
import { createStore } from './store'

// ------------------------------------------------------------------ accounts
// The server pushes one snapshot per account. `account` is the chosen one's:
// what the app shows, and the account every new order names.

interface Book {
  snap: AccountSnapshot
  /** loaded from tastytrade, and received on the current connection */
  live: boolean
}

const books = new Map<string, Book>()
/** orders that took the place of another and were seen working */
const takenOn = new Set<string>()
const kept = (s: AccountSnapshot): AccountSnapshot => ({ ...s, orders: keepTakenOn(takenOn, s.orders) })
let chosen: string | undefined

export const account = createStore<AccountSnapshot | null>(null)
/** `account` is live: its positions can be relied on to open or close. */
export const accountLive = createStore(false)
/** The orders of every account on the login: a result on screen can be about another one than the chosen. */
export const everyOrder = createStore<readonly Order[]>([])

/** The orders of this account, if it is live: only then is a working order one of them. */
export function ordersOf(accountNumber: string): readonly Order[] | undefined {
  const b = books.get(accountNumber)
  return b?.live ? b.snap.orders : undefined
}

function publish() {
  const b = chosen ? books.get(chosen) : undefined
  account.set(b?.snap ?? null)
  accountLive.set(!!b?.live)
  everyOrder.set([...books.values()].flatMap((x) => x.snap.orders))
}

/** Show and trade this account. */
export function chooseAccount(accountNumber: string) {
  chosen = accountNumber
  publish()
}

/** The last known state, shown at launch until the server sends the real one. */
export function seedAccount(s: AccountSnapshot | null | undefined) {
  if (!s?.accountNumber || books.has(s.accountNumber)) return
  books.set(s.accountNumber, { snap: kept(s), live: false })
  chosen ??= s.accountNumber
  publish()
}

/** A snapshot from the server. Within one server session an older one never replaces a newer one. */
export function applyAccount(s: AccountSnapshot) {
  const id = s.accountNumber
  if (!id) return
  const prev = books.get(id)
  if (prev?.live && prev.snap.epoch === s.epoch && (s.seq ?? 0) < (prev.snap.seq ?? 0)) return
  books.set(id, { snap: kept(s), live: s.loaded !== false })
  publish()
}

/** An account is shown (else ask the server which one this device chose). */
export const hasAccount = () => chosen !== undefined

/** Every account on the login, after connecting. `fallback` is shown when none is chosen, or the chosen one is gone. */
export function applyAccounts(all: AccountSnapshot[], fallback: string | undefined) {
  const ids = new Set(all.map((s) => s.accountNumber))
  for (const id of books.keys()) if (!ids.has(id)) books.delete(id)
  if (!ids.has(chosen)) chosen = fallback ?? all[0]?.accountNumber
  for (const s of all) applyAccount(s)
  publish()
}

/** The connection went away: what is known is history until the server sends it again. */
export function markAccountsStale() {
  for (const b of books.values()) b.live = false
  publish()
}

export function clearAccounts() {
  books.clear()
  takenOn.clear()
  chosen = undefined
  publish()
}

/** Signed position in the chosen account (0 when flat). */
export function positionQty(symbol: string): number {
  return account.get()?.positions.reduce((n, p) => (p.symbol === symbol ? n + p.quantity : n), 0) ?? 0
}

/** Whether that quantity may be old: an order filled in it, and the server is reading it again. */
export function positionStale(symbol: string): boolean {
  return !!account.get()?.positions.some((p) => p.symbol === symbol && p.stale)
}

// ------------------------------------------------------------------ approvals, watchlists

export const approvals = createStore<AgentApproval[]>([])

export const DEFAULT_LISTS: Watchlist[] = [
  {
    name: 'Main',
    items: ['SPY', 'QQQ', 'IWM', 'AAPL', 'MSFT', 'NVDA', 'AMZN', 'META', 'TSLA', 'GOOGL', 'AMD', 'TLT', 'GLD'].map((s) => ({
      symbol: s,
      instrumentType: 'Equity' as const,
      streamerSymbol: s
    }))
  }
]

/** Synced watchlists; `rev` -1 means "not loaded from the server yet". */
export const watchlists = createStore<SyncedWatchlists>({ lists: DEFAULT_LISTS, rev: -1 })

export function itemOf(i: Instrument): WatchItem {
  return { symbol: i.symbol, instrumentType: i.instrumentType, streamerSymbol: i.streamerSymbol }
}

export function instrumentOf(w: WatchItem): Instrument {
  return { symbol: w.symbol, instrumentType: w.instrumentType, streamerSymbol: w.streamerSymbol }
}

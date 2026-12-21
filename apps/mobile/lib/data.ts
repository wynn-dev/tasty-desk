// Server-fed data: account, agent approvals, synced watchlists. Seeded from the
// launch cache so the first frame has content; replaced when live.
import type { AccountSnapshot, AgentApproval, Instrument, Position, SyncedWatchlists, Watchlist, WatchItem } from '@tasty-desk/core/types'
import { createStore } from './store'

export const account = createStore<AccountSnapshot | null>(null)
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

export function positionQty(symbol: string): number {
  const a = account.get()
  if (!a) return 0
  return a.positions.filter((p) => p.symbol === symbol && (!a.selected || p.accountNumber === a.selected)).reduce((n, p) => n + p.quantity, 0)
}

export function positionsFor(underlying: string): Position[] {
  const a = account.get()
  return a ? a.positions.filter((p) => p.underlying === underlying || p.symbol === underlying) : []
}

export function itemOf(i: Instrument): WatchItem {
  return { symbol: i.symbol, instrumentType: i.instrumentType, streamerSymbol: i.streamerSymbol }
}

export function instrumentOf(w: WatchItem): Instrument {
  return { symbol: w.symbol, instrumentType: w.instrumentType, streamerSymbol: w.streamerSymbol }
}

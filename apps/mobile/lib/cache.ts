// The launch cache: what the first frame shows before the socket is up.
// Read synchronously from One.Storage at module load; written a few seconds
// after changes and whenever the app goes to the background.
import type { AccountSnapshot, Candle, Quote, SyncedWatchlists } from '@tasty-desk/core/types'
import { One } from 'one'
import { account, seedAccount, watchlists } from './data'
import { readJson, removeKey, writeJson } from './persist'
import { seedQuotes, snapshotQuotes } from './quotes'
import { ui } from './state'

const KEY = 'td.cache.v1'

export interface LaunchCache {
  savedAt: number
  account: AccountSnapshot | null
  watchlists: SyncedWatchlists
  quotes: Record<string, Quote>
  /** last chart shown: candle key and its most recent bars */
  chart?: { key: string; bars: Candle[] }
}

let chartBars: LaunchCache['chart']

/** Load the cache into the stores. Call once, before the first render. */
export function loadCache(): LaunchCache | undefined {
  const c = readJson<LaunchCache>(KEY)
  if (!c) return undefined
  seedAccount(c.account)
  if (c.watchlists?.lists?.length) watchlists.set({ ...c.watchlists, rev: -1 })
  seedQuotes(c.quotes)
  chartBars = c.chart
  return c
}

/** Another server's data: gone from the disk and from the next save. */
export function dropCache() {
  chartBars = undefined
  removeKey(KEY)
  removeKey('td.lastOrders')
}

export function cachedBars(key: string): Candle[] | undefined {
  return chartBars?.key === key ? chartBars.bars : undefined
}

export function rememberBars(key: string, bars: Candle[]) {
  chartBars = { key, bars: bars.slice(-400) }
  schedule()
}

function symbolsToKeep(): Set<string> {
  const out = new Set<string>()
  for (const l of watchlists.get().lists) for (const i of l.items) out.add(i.streamerSymbol)
  for (const p of account.get()?.positions ?? []) if (p.streamerSymbol) out.add(p.streamerSymbol)
  out.add(ui.get().symbol.streamerSymbol)
  return out
}

export function saveCache() {
  timer && clearTimeout(timer)
  timer = null
  const c: LaunchCache = {
    savedAt: Date.now(),
    account: account.get(),
    watchlists: watchlists.get(),
    quotes: snapshotQuotes(symbolsToKeep()),
    chart: chartBars
  }
  writeJson(KEY, c)
}

let timer: ReturnType<typeof setTimeout> | null = null
function schedule() {
  if (timer) return
  timer = setTimeout(saveCache, 5000)
}

/** Keep the cache current while the app runs. */
export function watchCache(): () => void {
  const offs = [account.subscribe(schedule), watchlists.subscribe(schedule), ui.subscribe(schedule)]
  const quotesTimer = setInterval(schedule, 15_000)
  const app = One.AppState.subscribe((s) => {
    if (s === 'background' || s === 'inactive') saveCache()
  })
  return () => {
    offs.forEach((o) => o())
    clearInterval(quotesTimer)
    app()
  }
}

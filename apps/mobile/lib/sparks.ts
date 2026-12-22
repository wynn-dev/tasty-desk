// Intraday sparklines for watchlist rows: one 15-minute candle snapshot per
// symbol (subscribe, take the snapshot, unsubscribe), then the live last price
// moves the final point. Cheap: no candle stream per row.
import { candleKey } from '@tasty-desk/core/quoteCodec'
import { Values } from 'one/values'
import { getClient, onServer } from './conn'
import { readJson, writeJson } from './persist'
import { getQuote } from './quotes'

const PERIOD = '15m'
const POINTS = 32
const series = new Map<string, number[]>(Object.entries(readJson<Record<string, number[]>>('td.sparks') ?? {}))
const loadedAt = new Map<string, number>()
const inflight = new Set<string>()

/** Bumped when any sparkline's history changes. */
export const sparkTick = Values.value(0)

onServer('candles', (u) => {
  for (const sym of inflight) {
    if (u.key !== candleKey(sym, PERIOD, false) || !u.snapshot) continue
    series.set(
      sym,
      u.candles.slice(-POINTS).map((c) => c.close)
    )
    loadedAt.set(sym, Date.now())
    inflight.delete(sym)
    getClient()?.unsubscribeCandles(sym, PERIOD, false)
    sparkTick.set(sparkTick.get() + 1)
    persist()
  }
})

let saveTimer: ReturnType<typeof setTimeout> | null = null
function persist() {
  if (saveTimer) return
  saveTimer = setTimeout(() => {
    saveTimer = null
    writeJson('td.sparks', Object.fromEntries(series))
  }, 3000)
}

/** Load (or refresh after 15 minutes) the sparklines for these symbols, a few at a time. */
export function ensureSparks(symbols: readonly string[]) {
  const c = getClient()
  if (!c || c.state !== 'ready') return
  const now = Date.now()
  for (const s of symbols) {
    if (inflight.size >= 6) break
    if (inflight.has(s) || now - (loadedAt.get(s) ?? 0) < 15 * 60_000) continue
    inflight.add(s)
    c.subscribeCandles(s, PERIOD, now - 2 * 86400_000, false)
    // never hold a subscription if the snapshot does not come
    setTimeout(() => {
      if (inflight.delete(s)) c.unsubscribeCandles(s, PERIOD, false)
    }, 8000)
  }
}

/** Closes for the sparkline, with the live last price as the final point. */
export function sparkline(sym: string): number[] | undefined {
  const s = series.get(sym)
  if (!s?.length) return undefined
  const last = getQuote(sym)?.last
  return last !== undefined ? [...s.slice(0, -1), last] : s
}

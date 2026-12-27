// Intraday sparklines for watchlist rows: one minute-by-minute candle snapshot per
// symbol (subscribe, take the snapshot, unsubscribe), then the live last price
// moves the final point. Cheap: no candle stream per row.
import { candleKey } from '@tasty-desk/core/quoteCodec'
import { Values } from 'one/values'
import { getClient, onServer } from './conn'
import { readJson, writeJson } from './persist'
import { minuteLine, type MinuteLine } from './minuteLine'
import { nextSparks } from './sparkQueue'

const PERIOD = '1m'
const KEY = 'td.minuteLines'
const series = new Map<string, MinuteLine>(Object.entries(readJson<Record<string, MinuteLine>>(KEY) ?? {}))
const loadedAt = new Map<string, number>()
const triedAt = new Map<string, number>()
const shownAt = new Map<string, number>()
const inflight = new Set<string>()
let wanted: readonly string[] = []

/** Bumped when any sparkline's history changes. */
export const sparkTick = Values.value(0)

onServer('candles', (u) => {
  for (const sym of inflight) {
    if (u.key !== candleKey(sym, PERIOD, false) || !u.snapshot) continue
    series.set(sym, minuteLine(u.candles))
    loadedAt.set(sym, Date.now())
    inflight.delete(sym)
    getClient()?.unsubscribeCandles(sym, PERIOD, false)
    sparkTick.set(sparkTick.get() + 1)
    persist()
    more()
  }
})

let saveTimer: ReturnType<typeof setTimeout> | null = null
function persist() {
  if (saveTimer) return
  saveTimer = setTimeout(() => {
    saveTimer = null
    writeJson(KEY, Object.fromEntries(wanted.map(s => [s, series.get(s)])))
  }, 3000)
}

/** The list whose sparklines to load, and to refresh after 15 minutes: the rows on screen first. */
export function ensureSparks(symbols: readonly string[]) {
  wanted = symbols
  more()
}

function more() {
  const c = getClient()
  if (!c || c.state !== 'ready') return
  const now = Date.now()
  for (const s of nextSparks({ wanted, shownAt, inflight, loadedAt, triedAt }, now)) {
    inflight.add(s)
    triedAt.set(s, now)
    c.subscribeCandles(s, PERIOD, now - 2 * 86400_000, false)
    // never hold a subscription if the snapshot does not come
    setTimeout(() => {
      if (!inflight.delete(s)) return
      c.unsubscribeCandles(s, PERIOD, false)
      more()
    }, 8000)
  }
}

/** A row on screen draws this symbol's line. */
export const sparkShown = (sym: string) => void shownAt.set(sym, Date.now())

export const sparkline = (sym: string) => series.get(sym)

onServer('left', () => {
  series.clear()
  loadedAt.clear()
  triedAt.clear()
  shownAt.clear()
  inflight.clear()
  wanted = []
  if (saveTimer) clearTimeout(saveTimer)
  saveTimer = null
  writeJson(KEY, undefined)
  sparkTick.set(sparkTick.get() + 1)
})

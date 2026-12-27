// Intraday sparklines for watchlist rows: one minute-by-minute candle snapshot per
// symbol (subscribe, take the snapshot, unsubscribe), then the live last price
// moves the final point. Cheap: no candle stream per row.
import { candleKey } from '@tasty-desk/core/quoteCodec'
import { getClient, onServer } from './conn'
import { readJson, writeJson } from './persist'
import { MINUTES, minuteLine, type MinuteLine } from './minuteLine'
import { createStore } from './store'
import { heldBars } from './subs'
import { nextSparks } from './sparkQueue'

const PERIOD = '1m'
const KEY = 'td.minuteLines'
const series = new Map<string, MinuteLine>(Object.entries(readJson<Record<string, MinuteLine>>(KEY) ?? {}))
const loadedAt = new Map<string, number>()
const triedAt = new Map<string, number>()
let visible = new Set<string>()
const inflight = new Set<string>()
let wanted: readonly string[] = []

export const sparklines = createStore<ReadonlyMap<string, MinuteLine>>(new Map(series))

onServer('candles', (u) => {
  for (const sym of inflight) {
    if (u.key !== candleKey(sym, PERIOD, false) || !u.snapshot) continue
    inflight.delete(sym)
    getClient()?.unsubscribeCandles(sym, PERIOD, false)
    received(sym, minuteLine(u.candles))
    more()
    break
  }
})

// The first screenful of snapshots often arrives together. Publish once.
let publish: ReturnType<typeof setTimeout> | null = null
function received(sym: string, data: MinuteLine) {
  loadedAt.set(sym, Date.now())
  // A refresh while the market is closed may have no bars at all.
  if (data.line.length || !series.has(sym)) series.set(sym, data)
  publish ??= setTimeout(() => {
    publish = null
    sparklines.set(new Map(series))
  }, 100)
  persist()
}

let saveTimer: ReturnType<typeof setTimeout> | null = null
function persist() {
  if (saveTimer) return
  saveTimer = setTimeout(() => {
    saveTimer = null
    writeJson(KEY, Object.fromEntries(wanted.map(s => [s, series.get(s)])))
  }, 3000)
}

/** Prefetch enough rows for the tallest pane, without bridge calls during a fling. */
export function ensureSparks(symbols: readonly string[], first: number) {
  const top = Math.max(0, first)
  wanted = symbols
  visible = new Set(symbols.slice(top, top + 28))
  more()
}

function more() {
  const c = getClient()
  if (!c || c.state !== 'ready') return
  const now = Date.now()
  let usedChart = false
  for (const s of nextSparks({ wanted, visible, inflight, loadedAt, triedAt }, now)) {
    const bars = heldBars(candleKey(s, PERIOD, false))
    if (bars?.length && bars[0]!.time <= bars.at(-1)!.time - (MINUTES - 1) * 60) {
      received(s, minuteLine(bars))
      usedChart = true
      continue
    }
    inflight.add(s)
    triedAt.set(s, now)
    // On a running market a refresh needs just the plotted minutes. The
    // initial request reaches back over the weekend to the prior session.
    const recent = loadedAt.has(s) && series.get(s)?.line.length
    c.subscribeCandles(s, PERIOD, now - (recent ? (MINUTES + 1) * 60_000 : 4 * 86400_000), false)
    // never hold a subscription if the snapshot does not come
    setTimeout(() => {
      if (c !== getClient() || !inflight.delete(s)) return
      c.unsubscribeCandles(s, PERIOD, false)
      more()
    }, 8000)
  }
  if (usedChart) more()
}

onServer('left', () => {
  series.clear()
  loadedAt.clear()
  triedAt.clear()
  visible.clear()
  if (publish) clearTimeout(publish)
  publish = null
  inflight.clear()
  wanted = []
  if (saveTimer) clearTimeout(saveTimer)
  saveTimer = null
  writeJson(KEY, undefined)
  sparklines.set(new Map(series))
})

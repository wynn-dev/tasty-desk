// How a symbol's chart looks: interval, series type, indicators, scales. Kept
// in memory at once, so the next chart of the symbol has it, and on disk a
// moment later (dragging a price axis changes it many times a second).
// Drawings are not part of it: see drawings.ts.
import type { ChartEngine, ChartState } from '@tasty-desk/charts'
import { readJson, writeJson } from './persist'

export interface ChartPrefs {
  interval?: string
  state?: Partial<ChartState>
}

const SAVE_MS = 400
const known = new Map<string, ChartPrefs>()
const saving = new Set<string>()

export function chartPrefs(symbol: string): ChartPrefs {
  let p = known.get(symbol)
  if (!p) known.set(symbol, (p = readJson<ChartPrefs>(`td.chart.${symbol}`) ?? {}))
  return p
}

function change(symbol: string, patch: ChartPrefs) {
  known.set(symbol, { ...chartPrefs(symbol), ...patch })
  if (saving.has(symbol)) return
  saving.add(symbol)
  setTimeout(() => {
    saving.delete(symbol)
    writeJson(`td.chart.${symbol}`, known.get(symbol))
  }, SAVE_MS)
}

export const keepInterval = (symbol: string, interval: string) => change(symbol, { interval })

export function keepLook(symbol: string, engine: ChartEngine) {
  const { drawings: _, ...state } = engine.getState()
  change(symbol, { state })
}

/** Give a new chart the symbol's look. False when it has none yet. */
export function applyLook(symbol: string, engine: ChartEngine, interval: string): boolean {
  const { state } = chartPrefs(symbol)
  if (!state) return false
  const { drawings: _, ...look } = state
  engine.setState({ ...look, interval })
  return true
}

import type { Drawing } from '../drawings/types.ts'
import type { SeriesType } from './renderSeries.ts'
import type { ChartState } from './types.ts'

/** What follows a symbol across panels, intervals and devices. */
export interface SymbolChartState {
  v: 1
  seriesType: SeriesType
  showVolume: boolean
  priceMode: 'normal' | 'log' | 'percent'
  indicators: ChartState['indicators']
  panes: number[]
  drawings: ChartState['drawings']
}

export const DEFAULT_SYMBOL_STATE: SymbolChartState = {
  v: 1,
  seriesType: 'candles',
  showVolume: true,
  priceMode: 'normal',
  indicators: [],
  panes: [3],
  drawings: []
}

export function isSymbolState(v: unknown): v is SymbolChartState {
  const s = v as SymbolChartState
  return !!s && typeof s === 'object' && s.v === 1 && Array.isArray(s.indicators) && Array.isArray(s.drawings) && s.drawings.every((d) => typeof d?.id === 'string')
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

/** Apply local edits by ID. An unchanged drawing follows the other device, including a deletion. */
export function mergeDrawings(base: Drawing[], mine: Drawing[], theirs: Drawing[]): Drawing[] {
  const by = (list: Drawing[]) => new Map(list.map((d) => [d.id, d]))
  const [was, my, their] = [by(base), by(mine), by(theirs)]
  const out: Drawing[] = []
  for (const d of theirs) {
    const m = my.get(d.id)
    const b = was.get(d.id)
    if (m) out.push(b && same(m, b) ? d : m)
    // not here: removed on this device, unless it is new or has changed since
    else if (!b || !same(d, b)) out.push(d)
  }
  // gone there: stays only if drawn or changed here
  for (const d of mine) if (!their.has(d.id) && !same(d, was.get(d.id))) out.push(d)
  return out
}

/** Reapply only the chart settings and individual drawings edited locally. */
export function mergeSymbolState(base: SymbolChartState, mine: SymbolChartState, theirs: SymbolChartState): SymbolChartState {
  const merged = { ...theirs }
  for (const key of ['seriesType', 'showVolume', 'priceMode', 'indicators', 'panes'] as const) {
    if (!same(mine[key], base[key])) Object.assign(merged, { [key]: mine[key] })
  }
  merged.drawings = mergeDrawings(base.drawings, mine.drawings, theirs.drawings)
  return merged
}

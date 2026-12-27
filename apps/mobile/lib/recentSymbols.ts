// Follow the shared selection even when the Search tab has never been up.
// Keep only the display fields. Picking a recent still resolves it afresh.
import type { Instrument } from '@tasty-desk/core/types'
import { onServer } from './conn'
import { readJson, writeJson } from './persist'
import { ui } from './state'
import { createStore } from './store'

export type Recent = Pick<Instrument, 'symbol' | 'description' | 'streamerSymbol'>
const key = 'td.recentSymbols'
export const recentSymbols = createStore(readJson<Recent[]>(key) ?? [])

export function withRecent(rows: Recent[], { symbol, description, streamerSymbol }: Recent): Recent[] {
  const prior = rows.find(row => row.symbol === symbol)
  return [{ symbol, description: description || prior?.description, streamerSymbol }, ...rows.filter(row => row.symbol !== symbol)].slice(0, 8)
}

let previous = ui.get().symbol
ui.subscribe(() => {
  const next = ui.get().symbol
  if (next === previous) return
  previous = next
  if (next.streamerSymbol) recentSymbols.set(rows => withRecent(rows, next))
})
recentSymbols.subscribe(() => writeJson(key, recentSymbols.get()))
onServer('left', () => recentSymbols.set([]))

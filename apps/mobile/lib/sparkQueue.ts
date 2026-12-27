// Which sparklines to ask the server for next. It keeps at most 100 candle
// series open for all its clients together, so a list asks for a few at a time,
// and for the next as soon as one has come.

export const AT_ONCE = 6
export const REFRESH_MS = 15 * 60_000
export const VISIBLE_MS = 60_000
/** a symbol whose bars did not come is asked for again after this */
export const RETRY_MS = 60_000

export interface SparkState {
  /** the list, top to bottom */
  wanted: readonly string[]
  /** the screenful starting at the last settled scroll position */
  visible: ReadonlySet<string>
  inflight: ReadonlySet<string>
  loadedAt: ReadonlyMap<string, number>
  triedAt: ReadonlyMap<string, number>
}

/** The symbols to ask for now: the rows on screen first, from the top, then the rest of the list. */
export function nextSparks(s: SparkState, now: number): string[] {
  const free = AT_ONCE - s.inflight.size
  if (free <= 0) return []
  const due = [...new Set(s.wanted)].filter((sym) => {
    const age = now - (s.loadedAt.get(sym) ?? -Infinity)
    const refresh = s.visible.has(sym) ? VISIBLE_MS : REFRESH_MS
    return !s.inflight.has(sym) && age >= refresh && now - (s.triedAt.get(sym) ?? -Infinity) >= RETRY_MS
  })
  return [...due.filter(sym => s.visible.has(sym)), ...due.filter(sym => !s.visible.has(sym))].slice(0, free)
}

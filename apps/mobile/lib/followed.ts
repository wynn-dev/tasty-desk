// The strikes on the screen, for a chart that stands beside them: it takes its
// heights from their rows, and a finger that moves the chart up or down moves
// them. The option chain says where its rows are; the chart panel follows.
import type { ChartEngine, PriceLevel, PriceZone } from '@tasty-desk/charts'
import { useEffect } from 'react'
import { createStore, useStore } from './store'
import type { Strikes } from './strikeScale'

export interface FollowedStrikes {
  /** changes with the strikes, or their size: not with every scroll */
  strikes: Strikes
  rowHeight: number
  /** where the first row's top edge is now, from the window's */
  offset: () => number
  onScroll: (moved: () => void) => () => void
  /** scroll by this many points; the end of a drag says how fast it still went, in points a second */
  drag: (dy: number) => void
  end: (velocity: number) => void
}

export const followed = createStore<FollowedStrikes | null>(null)
/** The ground the picked legs gain and lose on, and the lines with a name. */
export const ground = createStore<{ zones: PriceZone[]; levels: PriceLevel[] }>({ zones: [], levels: [] })

/** The charts that hand their drags on: an engine adds up its callbacks, so each is told once. */
const told = new WeakSet<ChartEngine>()

/** Have this chart stand at the strikes' heights while they are on the same screen. `shown`: the chart's own screen is up. */
export function useStrikeScale(engine: ChartEngine, shown: boolean) {
  const rows = useStore(followed)
  const { zones, levels } = useStore(ground)
  const on = shown && rows !== null
  useEffect(() => {
    if (!on || !rows) return
    if (!told.has(engine)) {
      told.add(engine)
      engine.on({ onRowsDrag: (dy) => followed.get()?.drag(dy), onRowsDragEnd: (velocity) => followed.get()?.end(velocity) })
    }
    const place = () => engine.followRows({ prices: rows.strikes, rowHeight: rows.rowHeight, offset: rows.offset() })
    place()
    return rows.onScroll(place)
  }, [engine, on, rows])
  useEffect(() => {
    if (!on) engine.followRows(null)
  }, [engine, on])
  useEffect(() => {
    engine.setZones(on ? zones : [])
    engine.setLevels(on ? levels : [])
  }, [engine, on, zones, levels])
}

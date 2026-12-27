// The candles beside the strikes on a narrow screen. They are painted in the
// strikes' own canvas, by the same scale, so the two cannot come apart. Where
// there is room for a real chart, lib/strikeScale.ts has that one follow.
import type { Candle } from '@tasty-desk/core/types'
import { useValue, type Value } from 'one/values'
import { useMemo, useRef } from 'react'
import { INTERVALS, useInterval } from '../../lib/intervals'
import { rowOf, type Strikes } from '../../lib/strikeScale'
import { useCandles } from '../../lib/subs'
import { box } from '../grid/ink'
import type { GridGeometry, SkContext } from '../grid/CanvasGrid'
import type { GridPalette } from '../grid/textCache'

/** From one candle to the next, and between the last one and the strikes. */
const STEP = 4
const GAP = 7

export interface SideBars {
  bars: { current: Candle[] }
  /** goes up when they change */
  changed: Value<number>
}

/** The last bars at the interval the app's charts have, live. */
export function useSideBars(symbol: string, streamer: string | undefined): SideBars {
  const id = useInterval(symbol)
  const { period, days } = INTERVALS.find((i) => i.id === id)!
  const bars = useRef<Candle[]>([])
  const key = `${streamer}|${period}`
  const of = useRef(key)
  // another symbol's candles stand at prices that mean nothing here
  if (of.current !== key) {
    of.current = key
    bars.current = []
  }
  const changed = useValue(0)
  const from = useMemo(() => Date.now() - days * 86_400_000, [days, streamer])
  useCandles(streamer, period, from, (next, snapshot) => {
    if (snapshot) bars.current = next.slice(-60)
    else {
      const all = [...bars.current]
      for (const b of next) {
        const at = all.findIndex((x) => x.time >= b.time)
        if (at < 0) all.push(b)
        else all.splice(at, all[at].time === b.time ? 1 : 0, b)
      }
      bars.current = all.slice(-60)
    }
    changed.set(changed.get() + 1)
  })
  return useMemo(() => ({ bars, changed }), [changed])
}

/** Paints them with the last one next to the strikes. Returns where it stands. */
export function paintBars(c: SkContext, g: GridGeometry, bars: readonly Candle[], strikes: Strikes, width: number, spot: number | undefined, pal: GridPalette): number {
  const right = width - GAP
  const y = (p: number) => rowOf(strikes, p)! * g.rowHeight - g.top
  for (let i = bars.length - 1, x = right; i >= 0 && x > STEP / 2; i--, x -= STEP) {
    const b = bars[i]
    // the bar that is still going ends at the price the line shows
    const close = i === bars.length - 1 && spot !== undefined ? spot : b.close
    const tone = close >= b.open ? pal.up : pal.down
    const [hi, lo] = [y(Math.max(b.high, close)), y(Math.min(b.low, close))]
    if (lo < 0 || hi > g.height) continue
    const [o, e] = [y(b.open), y(close)]
    box(c, x - 0.5, hi, 1, lo - hi, tone)
    box(c, x - 1.4, Math.min(o, e), 2.8, Math.max(1, Math.abs(o - e)), tone)
  }
  return right
}

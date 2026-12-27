// The bars of a chart: the kept ones first, then the server's snapshot and
// stream. Until a chart has any, the one before it stays drawn, pale, so a new
// symbol or interval never empties the screen. Of another symbol only the bars stay.
import type { SkiaChartSurface } from '@tasty-desk/charts/skia'
import { candleKey } from '@tasty-desk/core/quoteCodec'
import type { Candle, Instrument } from '@tasty-desk/core/types'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { cachedBars, rememberBars } from '../lib/cache'
import { chartView } from '../lib/chartView'
import { INTERVALS, type IntervalId } from '../lib/intervals'
import { heldBars, useCandles } from '../lib/subs'

/** `late`: the server was asked, and has said nothing for a while. */
export type BarsState = 'wait' | 'bars' | 'empty' | 'late'

const LATE_MS = 12_000

export function useBars(surface: SkiaChartSurface, symbol: Instrument, interval: IntervalId, wide: boolean, online: boolean) {
  const { engine } = surface
  const iv = INTERVALS.find((i) => i.id === interval) ?? INTERVALS[1]
  const [got, setGot] = useState<{ surface: SkiaChartSurface; state: BarsState }>({ surface, state: 'wait' })
  const state = got.surface === surface ? got.state : 'wait'
  const tell = (next: BarsState) => setGot((g) => (g.surface === surface && g.state === next ? g : { surface, state: next }))

  const key = candleKey(symbol.streamerSymbol, iv.period, false)
  // a chart that gets narrow, or wide, stays where it is
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const view = useMemo(() => chartView(engine, key, wide ? 140 : 90), [engine, key])
  useEffect(() => {
    view.open()
    const bars = cachedBars(key)
    if (bars?.length) {
      view.setBars(bars)
      tell('bars')
    }
    return view.close
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view, key])
  const fromTime = useMemo(() => Date.now() - iv.days * 86400_000, [iv.days, symbol.symbol])
  /** for one render nothing is asked for, so that the next one asks again */
  const [again, setAgain] = useState(false)
  useEffect(() => {
    if (again) setAgain(false)
  }, [again])
  useCandles(again ? undefined : symbol.streamerSymbol, iv.period, fromTime, (bars: Candle[], snapshot) => {
    if (snapshot) {
      view.setBars(bars)
      rememberBars(key, bars)
    } else {
      const had = engine.series.length
      for (const b of bars) engine.updateBar(b)
      // a slow history: the live bar was the snapshot, and the rest comes as updates
      if (engine.series.length > had + 1) rememberBars(key, heldBars(key) ?? bars)
    }
    tell(engine.series.length ? 'bars' : 'empty')
  })
  useEffect(() => {
    if (state !== 'wait' || !online) return
    const t = setTimeout(() => tell('late'), LATE_MS)
    return () => clearTimeout(t)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [surface, state, online])

  // the one that is drawn, and which are kept for it. A tab out of sight has its effects
  // stopped and its chart kept: only one that another replaced gives its paints back here
  const before = useRef({ surface, of: symbol.symbol })
  const now = state === 'wait' && online ? before.current : { surface, of: symbol.symbol }
  const drawn = now.surface
  // before it is seen beside the new symbol's name
  useLayoutEffect(() => {
    if (now.of !== symbol.symbol) drawn.engine.asBackdrop(engine)
  }, [drawn, engine, now.of, symbol.symbol])
  const kept = useRef(new Set<SkiaChartSurface>())
  useEffect(() => {
    before.current = now
    kept.current.add(surface).add(drawn)
    for (const s of kept.current)
      if (s !== surface && s !== drawn) {
        s.dispose()
        kept.current.delete(s)
      }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [surface, drawn])
  useEffect(() => {
    surface.start()
    return () => surface.stop()
  }, [surface])

  return {
    state,
    drawn,
    /** `drawn` is another interval's: it is pale as a whole. Another symbol's makes only its bars pale (`asBackdrop`). */
    pale: drawn !== surface && now.of === symbol.symbol,
    tryAgain() {
      tell('wait')
      setAgain(true)
    }
  }
}

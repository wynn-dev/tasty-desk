// A live chart to look at and not to touch: beside an approval, say. It has no
// gestures, saves nothing and writes to no store.
import { CME_SESSION, ChartEngine, US_EQUITY_SESSION } from '@tasty-desk/charts'
import { SkiaChartSurface } from '@tasty-desk/charts/skia'
import { candleKey } from '@tasty-desk/core/quoteCodec'
import type { Candle, Instrument } from '@tasty-desk/core/types'
import * as UI from 'one/ui'
import { useEffect, useMemo, useRef } from 'react'
import { cachedBars } from '../lib/cache'
import { engineInterval } from '../lib/chartWords'
import { conn } from '../lib/conn'
import { TEST_HOOKS } from '../lib/hooks'
import { INTERVALS, type IntervalId } from '../lib/intervals'
import type { Insets } from '../lib/layout'
import { useStore } from '../lib/store'
import { useCandles, useQuoteSubs } from '../lib/subs'
import { noCanvas } from '../lib/testing'
import { chartTheme } from './chartTheme'
import { useSize } from './size'
import { useDark } from './theme'

export interface ChartMark {
  id: string
  price: number
  /** "Buy 100" */
  label: string
  side: 'buy' | 'sell'
}
const NO_MARKS: readonly ChartMark[] = []
const NO_INSETS: Insets = { top: 0, right: 0, bottom: 0, left: 0 }

/** Fills its parent. `clear`: what of it something else covers. A line out of the bars' range is brought into view. */
export function LiveChart({ instrument, interval = '5m', clear = NO_INSETS, lines = NO_MARKS, testID }: { instrument: Instrument; interval?: IntervalId; clear?: Insets; lines?: readonly ChartMark[]; testID?: string }) {
  const { symbol, streamerSymbol, instrumentType } = instrument
  const dark = useDark()
  const still = useStore(noCanvas)
  const online = useStore(conn, (c) => c.state === 'ready')
  const host = useRef<HTMLDivElement | null>(null)
  const size = useSize(host)
  const iv = INTERVALS.find((i) => i.id === interval) ?? INTERVALS[1]
  const surface = useMemo(() => {
    const engine = new ChartEngine({
      interval: engineInterval(interval),
      session: instrumentType === 'Future' ? CME_SESSION : US_EQUITY_SESSION,
      theme: chartTheme(dark, online),
      look: 'phone',
      insets: clear,
      volumeOverlay: true
    })
    engine.setLegend('crosshair')
    return new SkiaChartSurface(engine, UI.Drawing, { pixelRatio: globalThis.devicePixelRatio || 3 })
    // rebuilt for what it shows; how it looks is applied below
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [symbol, interval])
  const { engine } = surface
  useEffect(() => engine.setTheme(chartTheme(dark, online)), [engine, dark, online])
  useEffect(() => engine.setInsets(clear), [engine, clear])
  useEffect(
    () => engine.setOrders(lines.map((l) => ({ id: l.id, price: l.price, quantity: 0, side: l.side, words: () => l.label, name: l.label, draggable: false, draft: true }))),
    [engine, lines]
  )
  const kept = useRef(surface)
  useEffect(() => {
    if (kept.current !== surface) kept.current.dispose()
    kept.current = surface
    surface.start()
    return () => surface.stop()
  }, [surface])

  const show = (bars: readonly Candle[]) => {
    engine.setBars(bars)
    engine.showLast(60)
  }
  useEffect(() => {
    const bars = cachedBars(candleKey(streamerSymbol, iv.period, false))
    if (bars?.length) show(bars)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [engine])
  const from = useMemo(() => Date.now() - iv.days * 86400_000, [iv.days, symbol])
  useCandles(streamerSymbol, iv.period, from, (bars, snapshot) => {
    if (snapshot) show(bars)
    else for (const b of bars) engine.updateBar(b)
  })
  useQuoteSubs([streamerSymbol])

  return (
    <div ref={host} data-testid={testID} aria-hidden style={{ position: 'absolute', left: 0, top: 0, right: 0, bottom: 0, pointerEvents: 'none' }}>
      {size.w > 0 && size.h > 0 && !(TEST_HOOKS && still) ? (
        <UI.Canvas width={size.w} height={size.h} signals={[surface.signal]} draw={(ctx) => surface.draw(ctx as never, size.w, size.h)} />
      ) : null}
    </div>
  )
}

import { Gestures, useGesture } from 'one/gestures'
import * as UI from 'one/ui'
import { useEffect, useMemo, useRef, useState } from 'react'
// @tasty-desk/charts, imported from source by relative path (no build step: erasable TS)
import { ChartEngine, US_EQUITY_SESSION } from '../../../../packages/charts/src/index.ts'
import { SkiaChartSurface, chartGesturePlan } from '../../../../packages/charts/src/adapters/skia/index.ts'
import { dir, px, signed } from '../../lib/format'
import { useQuote, useSubscriptions } from '../../lib/hooks'
import { candles } from '../../lib/market'
import { flags } from '../../lib/flags'

const INTERVALS: Record<number, string> = { 60: '1m', 300: '5m' }

export function Chart({ symbol, period }: { symbol: string; period: number }) {
  const host = useRef<HTMLDivElement | null>(null)
  const [size, setSize] = useState({ w: 0, h: 0 })

  const surface = useMemo(() => {
    const engine = new ChartEngine({
      symbol,
      interval: INTERVALS[period] ?? '1m',
      session: US_EQUITY_SESSION,
      tickSize: 0.01,
      showVolume: true,
      showLastPrice: true,
      showCountdown: true
    })
    engine.addIndicator('ema', { length: 21 })
    engine.addIndicator('vwap')
    return new SkiaChartSurface(engine, UI.Drawing, { pixelRatio: globalThis.devicePixelRatio || 2, paragraphCache: flags.paragraphCache })
  }, [symbol, period])

  useEffect(() => {
    const engine = surface.engine
    const sub = candles(symbol, period, (b) => engine.updateBar({ ...b }))
    engine.setBars(sub.history.map((b) => ({ ...b })))
    engine.showLast(160)
    engine.setPositions(symbol === 'SPY' ? [{ id: 'pos', price: 690, quantity: -50 }] : [{ id: 'pos', price: 612.4, quantity: 100 }])
    surface.start()
    return () => {
      sub.release()
      surface.stop()
    }
  }, [surface, symbol, period])
  useEffect(() => () => surface.dispose(), [surface])

  useEffect(() => {
    const el = host.current
    if (!el) return
    const measure = () => {
      const r = el.getBoundingClientRect()
      setSize((s) => (Math.round(r.width) === s.w && Math.round(r.height) === s.h ? s : { w: Math.round(r.width), h: Math.round(r.height) }))
    }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const gestures = useGesture(useMemo(() => chartGesturePlan(surface.engine, Gestures), [surface]))

  return (
    <div className="panel-body">
      <div className="toolbar">
        <span className="link-chip" />
        <input className="sym-input" defaultValue={symbol} />
        <div className="seg">
          {['1m', '5m', '15m', '1h', '1d'].map((iv) => (
            <span key={iv} className={iv === INTERVALS[period] ? 'seg-b seg-on' : 'seg-b'}>
              {iv}
            </span>
          ))}
        </div>
        <span className="muted" style={{ fontSize: 10.5 }}>EMA 21 · VWAP</span>
      </div>
      <ChartHead symbol={symbol} />
      <div ref={host} className="chart-host">
        <div ref={gestures} style={{ position: 'absolute', left: 0, top: 0, right: 0, bottom: 0, touchAction: 'none' }}>
          {size.w > 0 && size.h > 0 && !flags.noChart ? (
            <UI.Canvas width={size.w} height={size.h} signals={[surface.signal]} draw={(c) => surface.draw(c, size.w, size.h)} />
          ) : null}
        </div>
      </div>
    </div>
  )
}

function ChartHead({ symbol }: { symbol: string }) {
  useSubscriptions([symbol])
  const q = useQuote(symbol)
  const chg = q ? q.last - q.prevClose : 0
  return (
    <div className="chart-head">
      <span className={dir(chg)}>
        {px(q?.last)} {q ? `${signed(chg)} (${signed((chg / q.prevClose) * 100)}%)` : ''}
      </span>
    </div>
  )
}

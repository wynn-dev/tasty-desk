// The chart: @tasty-desk/charts on One's Skia canvas, and nothing round it: its
// controls are the navigation bar's and the bar's (lib/chartHere.ts,
// lib/intervals.ts, lib/barTakes.ts). Pinch, pan, hold for a price and what to
// do with it, two fingers to measure, and the lines of what is held, works, is
// written or is watched. No touch on it sends anything.
import { CME_SESSION, ChartEngine, SERIES_TYPES, US_EQUITY_SESSION, newId, type ChartCallbacks, type ChartHold } from '@tasty-desk/charts'
import { SkiaChartSurface, chartGesturePlan } from '@tasty-desk/charts/skia'
import { envLabel, type ShownEnv } from '@tasty-desk/core/orderWords'
import { nameOf } from '@tasty-desk/core/symbols'
import { One, useHeaderHeight, useIsFocused, useReducedMotion } from 'one'
import { Gestures, useGesture } from 'one/gestures'
import * as UI from 'one/ui'
import { useEffect, useMemo, useRef, useState } from 'react'
import { assistive } from '../lib/assistive'
import { barTakes, onChart, sayInBar } from '../lib/barTakes'
import { legendFits, legendRoom, legendTop, noticesAt, overPane, overSheet } from '../lib/chartFit'
import { chartHere, type ChartControls } from '../lib/chartHere'
import { applyLook, keepLook, matchLook } from '../lib/chartPrefs'
import { SERIES_LABEL, TOOL_LABEL, engineInterval } from '../lib/chartWords'
import { conn } from '../lib/conn'
import { connWords, lastReady } from '../lib/connWords'
import { dragged, dropDragged } from '../lib/draggedOrder'
import { dragFeel, ticker } from '../lib/dragFeel'
import { useStrikeScale } from '../lib/followed'
import { haptic } from '../lib/haptics'
import { TEST_HOOKS } from '../lib/hooks'
import { useInterval } from '../lib/intervals'
import type { Insets, Rect } from '../lib/layout'
import { barSheet, ticketOpen } from '../lib/nav'
import { cancelOrder, changePrice, openTrade } from '../lib/orderEntry'
import { useFresh, useQuote } from '../lib/quotes'
import { ui } from '../lib/state'
import { useStore } from '../lib/store'
import { useQuoteSubs } from '../lib/subs'
import { noCanvas } from '../lib/testing'
import { barText, useTextScale } from '../lib/textScale'
import { ticketCovers } from '../lib/ticketSheet'
import { ChartAssist } from './ChartAssist'
import { lastClose, useChartAlerts } from './chartAlerts'
import { useBars } from './chartBars'
import { useDrawing } from './chartDrawing'
import { useChartOrders } from './chartOrders'
import { chartTheme } from './chartTheme'
import { GlassRow, type RowItem } from './GlassRow'
import { Indicators, useIndicatorsCover } from './Indicators'
import { NoticeStrip } from './NoticeStrip'
import { useRail } from './Page'
import { SaidInBar } from './SaidInBar'
import { useSize } from './size'
import { useDark } from './theme'

/** Orders on this server go nowhere: its tag in the legend while there is no bar to say it. Live has none. */
const simulated = (env: ShownEnv | undefined) => (env === 'mock' || env === 'sandbox' ? envLabel(env) : undefined)

const toggleFull = () => {
  haptic.tap('light')
  ui.set((s) => ({ ...s, chartFullscreen: !s.chartFullscreen }))
}

/** The times under the plot. */
const TIMES = 28

/** What was touched, and what can be done with it. */
interface Touched {
  of: ChartEngine
  kind: 'alert' | 'indicator'
  ids: string[]
  x: number
  y: number
}

/** `clear`: what of it the system's bars, and a panel over it, cover: the plot runs beneath them, prices and times stay clear. `pane`: where it stands in the window. */
export function ChartPanel({ clear: covered, pane, testID = 'chart' }: { clear: Insets; pane?: Rect; testID?: string }) {
  const symbol = useStore(ui, (s) => s.symbol)
  const title = nameOf(symbol.symbol, symbol.instrumentType)
  const still = useStore(noCanvas)
  const shown = useIsFocused()
  const dark = useDark()
  const full = useStore(ui, (s) => s.chartFullscreen)
  const c = useStore(conn)
  const online = c.state === 'ready'
  const tags = barText(useTextScale())
  const motion = !useReducedMotion()
  const rail = useRail()
  const interval = useInterval(symbol.symbol)
  /** the indicators' sheet: with one of them open, or none */
  const [sheet, setSheet] = useState<{ at?: string } | null>(null)
  const [refused, refuse] = useState<string | null>(null)
  const [hold, setHold] = useState<(ChartHold & { of: ChartEngine }) | null>(null)
  const [touched, setTouched] = useState<Touched | null>(null)
  const host = useRef<HTMLDivElement | null>(null)
  const size = useSize(host)
  const ticket = useStore(ticketOpen)
  const covers = Math.max(useStore(ticketCovers), useIndicatorsCover(!!sheet))
  const clear = useMemo(() => overSheet({ ...covered, top: legendTop(covered.top, full) }, size.h, covers), [covered, full, size.h, covers])
  const { trouble } = connWords(c, useStore(lastReady))
  const tag = full ? simulated(c.status?.env) : undefined
  // what the engine reports
  const on = useRef<{ engine?: ChartEngine; calls: ChartCallbacks }>({ calls: {} })
  const surface = useMemo(() => {
    const engine = new ChartEngine({
      symbol: title,
      interval: engineInterval(interval),
      session: symbol.instrumentType === 'Future' ? CME_SESSION : US_EQUITY_SESSION,
      theme: chartTheme(dark, online),
      look: 'phone',
      insets: clear,
      volumeOverlay: true,
      showVolume: true,
      showLastPrice: true,
      showCountdown: true
    })
    if (!applyLook(symbol.symbol, engine, engineInterval(interval))) {
      engine.addIndicator('ema', { length: 21 }, { style: { ma: { width: 1.3 } } })
      engine.addIndicator('vwap', {}, { style: { vwap: { width: 1.3 } } })
    }
    // from its first paint on: with the bars away nothing else names it
    engine.setTitled(full, trouble)
    engine.setLegendTag(tag)
    // it adds up every callback it is given: these once, and they go to this render's handlers. A chart that
    // another took the place of has no say: its prices are of another symbol
    const to = () => (on.current.engine === engine ? on.current.calls : {})
    engine.on({
      onStateChange: () => to().onStateChange?.(),
      onDrawingsChange: (list) => to().onDrawingsChange?.(list),
      onSelectionChange: (id) => to().onSelectionChange?.(id),
      onDrawingDoubleClick: (id) => to().onDrawingDoubleClick?.(id),
      onToolDone: (type) => to().onToolDone?.(type),
      onOrderDrag: (id, price, at) => to().onOrderDrag?.(id, price, at),
      onOrderDragPreview: (id, price) => to().onOrderDragPreview?.(id, price),
      onAlertDrag: (id, price) => to().onAlertDrag?.(id, price),
      onAlertDragPreview: (id, price) => to().onAlertDragPreview?.(id, price),
      onLineSelect: (id) => to().onLineSelect?.(id),
      onCrosshairMove: (at) => to().onCrosshairMove?.(at),
      onHold: (h) => to().onHold?.(h),
      onMeasure: (m) => to().onMeasure?.(m),
      onSnap: () => to().onSnap?.(),
      onTap: (tap) => to().onTap?.(tap)
    })
    return new SkiaChartSurface(engine, UI.Drawing, { pixelRatio: globalThis.devicePixelRatio || 3 })
    // the engine is rebuilt per symbol and interval; theme changes are applied below
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [symbol.symbol, interval])
  const engine = surface.engine
  const bars = useBars(surface, symbol, interval, size.w > 600, online)
  useStrikeScale(engine, shown)
  const [seriesType, setSeriesType] = useState(engine.getState().seriesType)
  const [autoScale, setAutoScale] = useState(engine.mainScale.autoScale)
  const asIs = () => {
    setSeriesType(engine.getState().seriesType)
    setAutoScale(engine.mainScale.autoScale)
  }
  useEffect(() => {
    asIs()
    setHold(null)
    setTouched(null)
    refuse(null)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [engine])

  useEffect(() => engine.setTheme(chartTheme(dark, online)), [engine, dark, online])
  useEffect(() => engine.setInsets(clear), [engine, clear])
  const header = useHeaderHeight()
  const room = legendRoom(clear.top, header, rail, full ? 3 : 2)
  useEffect(() => engine.setLegendRoom(room, room && header), [engine, room, header])
  // a notice says what became of an order: its stop, out of view, is named beside it and not under it
  const notices = useStore(noticesAt)
  useEffect(() => engine.setOver(overPane(notices, pane)), [engine, notices, pane])
  // the bar would shine through it, as through the bar's own sheets
  const open = shown && !!sheet
  useEffect(() => {
    if (!open) return
    barSheet.set('indicators')
    return () => barSheet.set((s) => (s === 'indicators' ? null : s))
  }, [open])
  // the bars bring its price; until then its quote is it
  const asked = full && bars.state !== 'bars' ? symbol.streamerSymbol : undefined
  const last = useQuote(asked)?.last
  const price = useFresh(asked) ? last : undefined
  useEffect(() => engine.setTitled(full, trouble, price), [engine, full, trouble, price])
  useEffect(() => engine.setMotion(motion), [engine, motion])
  useEffect(() => engine.setTagScale(Math.max(1, tags)), [engine, tags])
  useEffect(() => engine.setLegendTag(tag), [engine, tag])
  useEffect(() => {
    if (size.h) engine.setLegend(legendFits(size.w - clear.left - clear.right, size.h - clear.top - clear.bottom) ? 'always' : 'crosshair')
  }, [engine, size, clear])

  useEffect(() => {
    if (!shown) return
    matchLook(symbol.symbol, engine)
    asIs()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shown, engine, symbol.symbol])

  // one sheet at a time, over the chart it is about
  useEffect(() => {
    if (ticket || !shown) setSheet(null)
  }, [ticket, shown])

  const orders = useChartOrders(engine, symbol)
  const alerts = useChartAlerts(engine, symbol, refuse)
  const drawing = useDrawing(engine, symbol.symbol, title, shown, refuse)
  useEffect(() => {
    // with the canvas left out nothing else lays the chart out, and a finger would land nowhere
    if (TEST_HOOKS && still) {
      engine.resize(size.w, size.h)
      engine.frame()
    }
  }, [engine, still, bars.state, clear, drawing.armed, size.w, size.h])

  const feel = useMemo(() => dragFeel(), [])
  const measured = useMemo(() => ({ tick: ticker(), bars: undefined as number | undefined }), [])
  /** the crosshair is up: a finger has held the chart */
  const pointing = useRef(false)
  useEffect(() => {
    const calls: ChartCallbacks = {
      onStateChange: () => {
        keepLook(symbol.symbol, engine)
        asIs()
      },
      onDrawingsChange: drawing.changed,
      onSelectionChange: drawing.select,
      onDrawingDoubleClick: (id) => drawing.write(id),
      onToolDone: drawing.done,
      onOrderDragPreview: (id, price) => {
        feel.moved(price, lastClose(engine))
        orders.dragging(id, price)
      },
      onOrderDrag: (id, price, at) => {
        feel.end()
        haptic.tap('medium')
        orders.dragged(id, price, at)
      },
      onAlertDragPreview: (_, price) => {
        setTouched(null)
        feel.moved(price, lastClose(engine))
      },
      onAlertDrag: (id, price) => {
        feel.end()
        haptic.tap('medium')
        alerts.move(id, price)
      },
      onLineSelect: (id) => {
        if (!id) setTouched((t) => (t?.kind === 'alert' ? null : t))
        // a tap elsewhere: the order keeps its price
        if (id !== dragged.get()?.order.id) dropDragged()
      },
      onCrosshairMove: (at) => {
        if (at && !pointing.current && !drawing.armed) haptic.tap('light')
        pointing.current = !!at
        // a point set or taken back is something to undo
        if (!at) drawing.look()
      },
      onHold: (h) => {
        setTouched(null)
        setHold(h && { ...h, of: engine })
      },
      onMeasure: (m) => {
        if (m && m.bars !== measured.bars) measured.tick()
        measured.bars = m?.bars
      },
      onSnap: () => haptic.tap('rigid'),
      onTap: ({ kind, ids, x, y, again }) => {
        haptic.select()
        if (kind === 'position') orders.tappedPosition(ids[0]!)
        else if (kind === 'order') orders.tappedOrder(ids, again)
        else if (kind === 'more') setSheet({})
        else if (kind === 'indicator' || kind === 'alert') {
          // the line that was in hand lets go
          if (kind === 'indicator') engine.selectLine(null)
          setTouched({ of: engine, kind, ids, x, y })
        }
      }
    }
    on.current = { engine, calls }
  })

  const gestures = useGesture(useMemo(() => chartGesturePlan(engine, Gestures, undefined, { edge: 16, onPlotDoubleTap: toggleFull }), [engine]))
  useQuoteSubs([symbol.streamerSymbol])

  const loading = online && bars.state === 'wait'
  useEffect(() => {
    if (!shown) return
    const mine: ChartControls = {
      seriesType,
      seriesTypes: SERIES_TYPES.map((id) => ({ id, label: SERIES_LABEL[id] })),
      setSeriesType: (type) => engine.setSeriesType(type),
      autoScale,
      setAutoScale: (to) => {
        engine.setAutoScale(to)
        setAutoScale(to)
      },
      loading,
      drawing: drawing.on,
      openIndicators: () => setSheet((s) => (s ? null : {})),
      draw() {
        setSheet(null)
        drawing.toggle()
      }
    }
    chartHere.set(mine)
    return () => chartHere.set((c) => (c === mine ? null : c))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shown, engine, seriesType, autoScale, loading, drawing.on])

  // ------------------------------------------------------------------ what a touch offers

  function holdItems({ price, time }: ChartHold): RowItem[] {
    const last = lastClose(engine)
    const side = last !== undefined && price > last ? 'sell' : 'buy'
    const then = (act: () => void) => () => {
      haptic.select()
      engine.endHold()
      act()
    }
    return [
      ...(online && !connWords(c).readOnly
        ? [{ id: 'order', label: side === 'buy' ? 'Buy limit' : 'Sell limit', icon: side === 'buy' ? ('arrow.down.to.line' as const) : ('arrow.up.to.line' as const), onClick: then(() => openTrade(symbol, { side, price })) }]
        : []),
      ...(alerts.locked ? [] : [{ id: 'alert', label: 'Alert', icon: 'bell' as const, onClick: then(() => void alerts.set(price)) }]),
      {
        id: 'line',
        label: 'Line',
        icon: 'minus',
        onClick: then(() => {
          const id = newId()
          engine.addDrawing({ id, type: 'hline', points: [{ time, price }] })
          engine.select(id)
        })
      },
      {
        id: 'copy',
        label: 'Copy',
        icon: 'doc.on.doc',
        onClick: then(() => {
          const words = engine.formatPrice(price)
          void One.Clipboard.setString(words)
          sayInBar(<SaidInBar title={`Copied ${words}`} />)
        })
      }
    ]
  }
  function touchedItems({ kind, ids }: Touched): RowItem[] {
    const [id] = ids as [string]
    const then = (act: () => void) => () => {
      haptic.select()
      setTouched(null)
      act()
    }
    if (kind === 'alert') return [{ id: 'remove', label: 'Remove', icon: 'trash', danger: true, onClick: then(() => alerts.remove([id])) }]
    const { hidden } = engine.getIndicators().find((i) => i.id === id) ?? {}
    return [
      { id: 'hide', label: hidden ? 'Show' : 'Hide', icon: hidden ? 'eye' : 'eye.slash', onClick: then(() => engine.setIndicatorHidden(id, !hidden)) },
      { id: 'settings', label: 'Settings', icon: 'slider.horizontal.3', onClick: then(() => setSheet({ at: id })) },
      { id: 'remove', label: 'Remove', icon: 'trash', danger: true, onClick: then(() => engine.removeIndicator(id)) }
    ]
  }
  // never one of the chart before
  const row = hold?.of === engine ? { at: hold, items: holdItems(hold) } : touched?.of === engine && !(touched.kind === 'alert' && alerts.locked) ? { at: touched, items: touchedItems(touched) } : null

  const take = useStore(barTakes, (t) => onChart(t, { ticket, full }))
  const assist = useStore(assistive)
  const { drawn, pale } = bars
  const none =
    bars.state === 'empty' ? 'No data for this interval' : bars.state === 'late' ? 'No data from the server' : bars.state === 'wait' && !online && !connWords(c).busy ? 'No saved data for this interval' : null
  const middle = { left: clear.left, right: clear.right, top: clear.top, bottom: clear.bottom }
  return (
    <div className="col grow" style={{ overflow: 'hidden' }} data-testid={testID}>
      <div ref={host} style={{ flex: 1, minHeight: 0, position: 'relative' }}>
        <div ref={gestures} onPointerDown={() => setTouched(null)} data-testid="chart-plot" className={pale ? 'plot plotWaits' : 'plot'}>
          {size.w > 0 && size.h > 0 && !(TEST_HOOKS && still) ? (
            <UI.Canvas width={size.w} height={size.h} signals={[drawn.signal]} draw={(ctx) => drawn.draw(ctx as never, size.w, size.h)} />
          ) : null}
        </div>
        {none ? (
          <div className="plotSays" style={middle} data-testid="chart-none">
            <span>{none}</span>
            {bars.state === 'late' ? (
              <button type="button" className="btn" onClick={bars.tryAgain} data-testid="chart-again">
                Try again
              </button>
            ) : null}
          </div>
        ) : null}
        {assist ? <ChartAssist spoken={spoken} acts={assistActs()} clear={clear} /> : null}
        {row ? <GlassRow {...row} size={size} clear={{ ...clear, bottom: clear.bottom + TIMES }} testID={row.at === hold ? 'hold' : 'touched'} /> : null}
        {refused || take ? (
          <div className="plotFoot" style={{ left: clear.left + 8, right: clear.right + 8, bottom: clear.bottom + TIMES + 8 }}>
            {refused ? <NoticeStrip sign="bad" title={refused} onClose={() => refuse(null)} testID="chart-refused" /> : null}
            {take ? (
              <UI.Glass className="plotBar" data-testid="chart-strip" style={{ borderRadius: 26 }}>
                {take}
              </UI.Glass>
            ) : null}
          </div>
        ) : null}
      </div>
      <Indicators open={!!sheet} at={sheet?.at} engine={engine} onClose={() => setSheet(null)} />
      {drawing.sheet}
    </div>
  )

  // ------------------------------------------------------------------ for VoiceOver

  function spoken() {
    const last = lastClose(engine)
    return [
      `Chart of ${title}, ${interval}`,
      last === undefined ? undefined : `price ${engine.formatPrice(last)}`,
      ...orders.positions.map((p) => `position ${p.words?.(last) ?? ''}`),
      ...orders.orders.map((o) => `${o.words?.(o.price) ?? o.name} at ${engine.formatPrice(o.price)}`)
    ]
      .filter(Boolean)
      .join(', ')
  }
  function assistActs() {
    return [
      ...orders.orders.flatMap((o) => {
        const order = orders.orderOf(o.id)
        const words = `${o.words?.(o.price) ?? o.name} at ${engine.formatPrice(o.price)}`
        return order
          ? [
              ...(orders.changeable(o.id) ? [{ id: `${o.id} change`, label: `Change ${words}`, onClick: () => changePrice(order) }] : []),
              ...(orders.cancellable(o.id) ? [{ id: `${o.id} cancel`, label: `Cancel ${words}`, onClick: () => cancelOrder(order) }] : [])
            ]
          : []
      }),
      ...(alerts.locked ? [] : alerts.alerts.map((a) => ({ id: a.id, label: `Remove alert at ${engine.formatPrice(a.price)}`, onClick: () => alerts.remove([a.id]) }))),
      ...engine.getDrawings().map((d) => ({ id: d.id, label: `Remove ${TOOL_LABEL[d.type]}${d.text ? ` ${d.text}` : ''}`, onClick: () => drawing.remove(d.id) }))
    ]
  }
}

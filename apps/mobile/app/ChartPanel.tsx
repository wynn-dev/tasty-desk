// The chart: @tasty-desk/charts on One's Skia canvas. Pinch/pan/long-press
// crosshair, intervals 1m..1M, series types, indicators, drawing tools
// (synced per symbol on the server), position and working-order lines, and
// dragging an order line to change its price (confirmed with Face ID). In a
// small panel the plot keeps its room: lib/chartFit.ts says what gives way.
import {
  CME_SESSION,
  ChartEngine,
  DRAWING_TYPES,
  SERIES_TYPES,
  US_EQUITY_SESSION,
  darkTheme,
  lightTheme,
  listIndicators,
  type ChartCallbacks,
  type Drawing,
  type DrawingType,
  type SeriesType
} from '@tasty-desk/charts'
import { SkiaChartSurface, chartGesturePlan } from '@tasty-desk/charts/skia'
import { isUnconfirmed } from '@tasty-desk/core/orderStatus'
import { describeOpenOrder } from '@tasty-desk/core/orders'
import { positionLines } from '@tasty-desk/core/pnl'
import { candleKey } from '@tasty-desk/core/quoteCodec'
import { nameOf } from '@tasty-desk/core/symbols'
import type { Candle, Instrument } from '@tasty-desk/core/types'
import { Gestures, useGesture } from 'one/gestures'
import * as UI from 'one/ui'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { cachedBars, rememberBars } from '../lib/cache'
import { HEAD, STRIP, changeFits, chartFit, legendFits, titleRoom } from '../lib/chartFit'
import { applyLook, chartPrefs, keepInterval, keepLook } from '../lib/chartPrefs'
import { chartView } from '../lib/chartView'
import { conn } from '../lib/conn'
import { account } from '../lib/data'
import { bindDrawings } from '../lib/drawings'
import { dayChange, dir, px } from '../lib/format'
import { tradeGate } from '../lib/gate'
import { haptic } from '../lib/haptics'
import { cornerHeight, type Size, type Space } from '../lib/layout'
import { openChange, orderSheet } from '../lib/orderSheet'
import { useFresh, useQuote } from '../lib/quotes'
import { ui } from '../lib/state'
import { useStore } from '../lib/store'
import { useCandles, useQuoteSubs, useTicks } from '../lib/subs'
import { leftOf, orderPrice } from '../lib/ticket'
import { lineLabel, linePrice, ordersForChart } from '../lib/orderRows'
import { snapLines } from '../lib/ticks'
import { QuoteStats } from './QuoteStats'
import { SymbolSearch } from './SymbolSearch'
import { useSize } from './size'
import { useDark } from './theme'
import { TEST_HOOKS } from '../lib/hooks'
import { noCanvas } from '../lib/testing'
import { quoteSlots, slotWidth } from '../lib/slots'
import { barText, pt, useTextScale } from '../lib/textScale'
import { useOrders } from '../lib/useOrders'
import { SheetBody, SheetTitle, TallSheet } from './SheetBody'

const INTERVALS = [
  { id: '1m', period: '1m', days: 2 },
  { id: '5m', period: '5m', days: 10 },
  { id: '15m', period: '15m', days: 20 },
  { id: '30m', period: '30m', days: 40 },
  { id: '1h', period: '1h', days: 90 },
  { id: '4h', period: '4h', days: 365 },
  { id: '1D', period: '1d', days: 5 * 365 },
  { id: '1W', period: '1w', days: 12 * 365 },
  { id: '1M', period: '1mo', days: 30 * 365 }
] as const
type IntervalId = (typeof INTERVALS)[number]['id']
const engineInterval = (id: IntervalId) => (id === '1D' ? '1d' : id === '1W' ? '1w' : id)

const SERIES_LABEL: Record<SeriesType, string> = {
  candles: 'Candles',
  hollow: 'Hollow',
  'heikin-ashi': 'Heikin Ashi',
  bars: 'OHLC bars',
  line: 'Line',
  area: 'Area',
  baseline: 'Baseline'
}
const TOOL_LABEL: Record<DrawingType, string> = {
  trend: 'Trend line',
  ray: 'Ray',
  extended: 'Extended line',
  hline: 'Horizontal line',
  hray: 'Horizontal ray',
  vline: 'Vertical line',
  channel: 'Parallel channel',
  rect: 'Rectangle',
  'fib-retracement': 'Fib retracement',
  'fib-extension': 'Fib extension',
  'price-range': 'Price range',
  'date-range': 'Date range',
  measure: 'Measure',
  long: 'Long position',
  short: 'Short position',
  text: 'Note',
  arrow: 'Arrow'
}

/** what the engine writes on a note until it has words */
const NEW_NOTE = 'Note'

const savedInterval = (symbol: string) => (chartPrefs(symbol).interval as IntervalId | undefined) ?? '5m'

/** What a screen that draws its own controls round a bare chart can do with it. */
export interface ChartControls {
  title: string
  interval: string
  intervals: readonly string[]
  setInterval(id: string): void
  seriesType: SeriesType
  seriesTypes: readonly { id: SeriesType; label: string }[]
  setSeriesType(type: SeriesType): void
  drawing: boolean
  openIndicators(): void
  /** choose a drawing tool, or put the one in hand away */
  draw(): void
}

/** `bare`: nothing but the plot, clear of `bottom`; the caller draws the controls. `space`: full screen, where the panel itself goes round the housing. `corner`: only its first rows do, beside the rest of one. */
export function ChartPanel({ compact, space, corner, bare, testID = 'chart' }: { compact?: boolean; space?: Space; corner?: Size; bare?: { bottom: number; top: number; children: (c: ChartControls) => ReactNode }; testID?: string }) {
  const symbol = useStore(ui, (s) => s.symbol)
  const title = nameOf(symbol.symbol, symbol.instrumentType)
  const still = useStore(noCanvas)
  const fullscreen = useStore(ui, (s) => s.chartFullscreen)
  const dark = useDark()
  const [interval, setIv] = useState<IntervalId>(() => savedInterval(symbol.symbol))
  const [sheet, setSheet] = useState<null | 'type' | 'ind' | 'draw' | 'symbol' | 'interval'>(null)
  const [tool, setTool] = useState<DrawingType | null>(null)
  const [selected, setSelected] = useState<Drawing | null>(null)
  const [note, setNote] = useState<Drawing | null>(null)
  /** the drawings asked about before they all go */
  const [clearing, setClearing] = useState<string[] | null>(null)
  const [refused, setRefused] = useState<string | null>(null)
  /** orders drawn at one spot, one of which was dragged to `price`: which one is asked */
  const [which, setWhich] = useState<{ ids: string[]; price: number } | null>(null)
  const iv = INTERVALS.find((i) => i.id === interval) ?? INTERVALS[1]
  const panel = useRef<HTMLDivElement | null>(null)
  const host = useRef<HTMLDivElement | null>(null)
  const room = useSize(panel)
  const size = useSize(host)
  const text = barText(useTextScale())
  const beside = (a?: Size | null, b?: Size | null) => ({ paddingLeft: a?.width ?? 0, paddingRight: b?.width ?? 0 })
  const up = space ? cornerHeight(space) : 0
  const down = space ? Math.max(space.bl?.height ?? 0, space.br?.height ?? 0) : 0
  // points at 100% text, beside the housing
  const right = space?.tr ?? corner
  const width = ((room.w || 402) - (space?.tl?.width ?? 0) - (right?.width ?? 0)) / text
  const fit = chartFit(width, room.h || 560)
  // a housing deeper than the title and the intervals leaves the quote room beside it
  const statsUp = up > HEAD + STRIP + 20

  useEffect(() => setIv(savedInterval(symbol.symbol)), [symbol.symbol])

  const surface = useMemo(() => {
    const engine = new ChartEngine({
      symbol: title,
      interval: engineInterval(interval),
      session: symbol.instrumentType === 'Future' ? CME_SESSION : US_EQUITY_SESSION,
      theme: dark ? darkTheme : lightTheme,
      showVolume: true,
      showLastPrice: true,
      showCountdown: true
    })
    if (!applyLook(symbol.symbol, engine, engineInterval(interval))) {
      engine.addIndicator('ema', { length: 21 })
      engine.addIndicator('vwap')
    }
    return new SkiaChartSurface(engine, UI.Drawing, { pixelRatio: globalThis.devicePixelRatio || 3 })
    // the engine is rebuilt per symbol and interval; theme changes are applied below
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [symbol.symbol, interval])
  const engine = surface.engine

  useEffect(() => engine.setTheme(dark ? darkTheme : lightTheme), [engine, dark])
  useEffect(() => {
    surface.start()
    return () => {
      surface.stop()
      surface.dispose()
    }
  }, [surface])
  useEffect(() => {
    if (size.h) engine.setLegend(!bare && legendFits(size.w, size.h) ? 'always' : 'crosshair')
  }, [engine, size, !!bare])

  // what the engine reports. It adds up every callback it is given, so it gets
  // these once and they go to this render's handlers
  const on = useRef<ChartCallbacks>({})
  useEffect(() => {
    engine.on({
      onStateChange: () => on.current.onStateChange?.(),
      onDrawingsChange: (list) => on.current.onDrawingsChange?.(list),
      onSelectionChange: (id) => on.current.onSelectionChange?.(id),
      onDrawingDoubleClick: (id) => on.current.onDrawingDoubleClick?.(id),
      onToolDone: (type) => on.current.onToolDone?.(type),
      onOrderDrag: (id, price, at) => on.current.onOrderDrag?.(id, price, at)
    })
  }, [engine])

  // drawings: kept per symbol, saved as they are made
  const drawings = useRef<ReturnType<typeof bindDrawings> | null>(null)
  useEffect(() => {
    const bound = bindDrawings(engine, symbol.symbol, (why) => {
      haptic.error()
      setRefused(why)
    })
    drawings.current = bound
    setSelected(null)
    setRefused(null)
    return () => {
      bound.stop()
      drawings.current = null
    }
  }, [engine, symbol.symbol])

  const drawing = (id: string | null) => engine.getDrawings().find((d) => d.id === id) ?? null
  const editNote = (id: string | null) => {
    const d = drawing(id)
    if (d?.type === 'text') setNote(d)
  }

  // bars: cache first, then the server's snapshot and stream
  const key = candleKey(symbol.streamerSymbol, iv.period, false)
  // a chart that turns compact, or no longer is, stays where it is
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const view = useMemo(() => chartView(engine, key, compact ? 90 : 140), [engine, key])
  useEffect(() => {
    view.open()
    const bars = cachedBars(key)
    if (bars?.length) view.setBars(bars)
    return view.close
  }, [view, key])
  const fromTime = useMemo(() => Date.now() - iv.days * 86400_000, [iv.days, symbol.symbol])
  useCandles(symbol.streamerSymbol, iv.period, fromTime, (bars: Candle[], snapshot) => {
    if (snapshot) {
      view.setBars(bars)
      rememberBars(key, bars)
    } else for (const b of bars) engine.updateBar(b)
  })

  // position and working-order lines
  const acct = useStore(account)
  const c = useStore(conn)
  const gate = tradeGate(c)
  const { working } = useOrders()
  const ordersHere = useMemo(() => ordersForChart(working, symbol.symbol), [working, symbol.symbol])
  const table = useTicks([symbol])
  // a dragged line stays where it was let go until its sheet closes; then the account's prices are drawn again
  const asked = useStore(orderSheet, (s) => s?.kind === 'change')
  const [redraw, setRedraw] = useState(0)
  useEffect(() => {
    if (!asked) setRedraw((n) => n + 1)
  }, [asked])
  useEffect(() => {
    // a line goes to valid prices only, so it stays put until those are known
    const snaps = snapLines(engine, symbol, table)
    engine.setPositions(positionLines(acct?.positions ?? [], symbol.symbol))
    engine.setOrders(
      ordersHere.map((o) => {
        const [leg] = o.legs
        return {
          id: o.id,
          price: linePrice(o)!,
          quantity: leftOf(o, leg),
          unconfirmed: isUnconfirmed(o),
          side: leg.action.startsWith('Buy') ? 'buy' : 'sell',
          label: lineLabel(o),
          draggable: gate.canModify && o.editable && snaps && orderPrice(o) !== undefined,
          cancellable: false
        }
      })
    )
  }, [engine, acct, ordersHere, symbol, table, gate.canModify, redraw])

  function dragged(id: string, price: number) {
    const o = ordersHere.find((x) => x.id === id)
    // the price the line is drawn at, as it is
    if (o) openChange(o, price)
  }

  useEffect(() => {
    on.current = {
      onStateChange: () => keepLook(symbol.symbol, engine),
      onDrawingsChange: () => drawings.current?.save(),
      onSelectionChange: (id) => setSelected(drawing(id)),
      onDrawingDoubleClick: editNote,
      onToolDone: (type) => {
        setTool(null)
        // a new note asks for its words
        if (type === 'text') editNote(engine.selectedDrawing)
      },
      onOrderDrag: (id, price, at) => {
        haptic.tap('medium')
        if (at.length > 1) setWhich({ ids: at, price })
        else dragged(id, price)
      }
    }
  })

  useEffect(() => {
    engine.setDrawingTool(tool, false)
    // with the canvas left out nothing else lays the chart out, and a tap would land nowhere
    if (TEST_HOOKS && still && tool) {
      engine.resize(size.w, size.h)
      engine.frame()
    }
  }, [engine, tool])

  const gestures = useGesture(useMemo(() => chartGesturePlan(engine, Gestures, undefined, bare ? 16 : 0), [engine, !!bare]))
  useQuoteSubs([symbol.streamerSymbol])

  function setInterval(id: IntervalId) {
    haptic.select()
    keepInterval(symbol.symbol, id)
    setIv(id)
  }

  const tools = (
    <>
      <button type="button" className="iconBtn" onClick={() => setSheet('type')} aria-label="Series type">
        TYPE
      </button>
      <button type="button" className="iconBtn" onClick={() => setSheet('ind')} aria-label="Indicators">
        IND
      </button>
      <button type="button" className={tool ? 'iconBtn accent' : 'iconBtn'} onClick={() => (tool ? setTool(null) : setSheet('draw'))} aria-label="Drawing tools">
        {tool ? 'DONE' : 'DRAW'}
      </button>
    </>
  )
  const intervals = INTERVALS.map((i) => (
    <button key={i.id} type="button" className={i.id === interval ? 'chip chipOn' : 'chip'} onClick={() => setInterval(i.id)} data-testid={`interval-${i.id}`}>
      {i.id}
    </button>
  ))

  const [, setSeries] = useState(0)
  const controls: ChartControls = {
    title,
    interval,
    intervals: INTERVALS.map((i) => i.id),
    setInterval: (id) => setInterval(id as IntervalId),
    seriesType: engine.getState().seriesType,
    seriesTypes: SERIES_TYPES.map((id) => ({ id, label: SERIES_LABEL[id] })),
    setSeriesType: (type) => {
      engine.setSeriesType(type)
      setSeries((n) => n + 1)
    },
    drawing: !!tool,
    openIndicators: () => setSheet('ind'),
    draw: () => (tool ? setTool(null) : setSheet('draw'))
  }

  return (
    <div ref={panel} className="panel grow" data-testid={testID}>
      {bare ? null : <div className="col" style={{ flex: 'none', minHeight: Math.max(up, corner?.height ?? 0), backgroundColor: 'var(--panel)', ...beside(space?.tl, right) }}>
        <div className="paneHead" style={{ gap: 6 }}>
          <button
            type="button"
            className="row"
            style={{ gap: 8, background: 'transparent', border: 0, padding: 0, minHeight: 38, overflow: 'hidden', flex: '0 1 auto' }}
            onClick={() => setSheet('symbol')}
            aria-label="Change symbol"
          >
            <span className="sym" style={{ fontSize: pt(15) }} data-testid="chart-symbol">
              {title}
            </span>
            <Last inst={symbol} room={titleRoom(width, text, fit)} />
          </button>
          {fit.intervals === 'title' ? (
            <UI.Scroll axis="x" style={{ flex: 1, minWidth: 0 }}>
              <div className="row" style={{ gap: 4, padding: '0 6px', minHeight: 38 }}>{intervals}</div>
            </UI.Scroll>
          ) : (
            <span className="grow" />
          )}
          <div className="row" style={{ flex: 'none' }}>
            {fit.intervals === 'button' ? (
              <button type="button" className="iconBtn accent" onClick={() => setSheet('interval')} aria-label={`Interval ${interval}`} data-testid="chart-interval">
                {interval}
              </button>
            ) : null}
            {fit.tools === 'title' ? tools : null}
            <button
              type="button"
              className="iconBtn"
              aria-label={fullscreen ? 'Exit full screen' : 'Full screen'}
              data-testid="chart-fullscreen"
              onClick={() => ui.set((s) => ({ ...s, chartFullscreen: !s.chartFullscreen }))}
            >
              <svg width={15} height={15} viewBox="0 0 15 15" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round">
                <path d={fullscreen ? 'M2 2l11 11M13 2L2 13' : 'M9 2h4v4M13 2L8.7 6.3M6 13H2V9M2 13l4.3-4.3'} />
              </svg>
            </button>
          </div>
        </div>
        {fit.intervals === 'row' ? (
          <UI.Scroll axis="x" style={{ flex: 'none', borderBottom: '1px solid var(--line)' }}>
            <div className="row bar" style={{ gap: 4, padding: fit.tools === 'row' ? '3px 4px' : '6px 8px' }}>
              {fit.tools === 'row' ? tools : null}
              {intervals}
            </div>
          </UI.Scroll>
        ) : null}
        {statsUp ? <QuoteStats inst={symbol} /> : null}
      </div>}
      <div ref={host} style={{ flex: 1, minHeight: 0, position: 'relative', marginBottom: bare?.bottom ?? 0 }}>
        <div ref={gestures} data-testid="chart-plot" style={{ position: 'absolute', left: 0, top: 0, right: 0, bottom: 0, touchAction: 'none' }}>
          {size.w > 0 && size.h > 0 && !(TEST_HOOKS && still) ? (
            <UI.Canvas width={size.w} height={size.h} signals={[surface.signal]} draw={(ctx) => surface.draw(ctx as never, size.w, size.h)} />
          ) : null}
        </div>
        {refused ? (
          <OnChart testID="drawing-refused">
            <span className="bannerErr" style={{ flex: 1 }}>{refused}</span>
            <button type="button" className="iconBtn" onClick={() => setRefused(null)} aria-label="Dismiss">
              ✕
            </button>
          </OnChart>
        ) : tool ? (
          <OnChart>
            <span className="accent">{TOOL_LABEL[tool]}</span>
            <span>Tap the points on the chart</span>
          </OnChart>
        ) : selected ? (
          <OnChart testID="drawing-selected">
            <span className="accent">{TOOL_LABEL[selected.type]}</span>
            {selected.type === 'text' ? (
              <button type="button" className="iconBtn" onClick={() => editNote(selected.id)} data-testid="note-edit">
                EDIT
              </button>
            ) : null}
            <button
              type="button"
              className="iconBtn down"
              data-testid="drawing-remove"
              onClick={() => {
                haptic.tap()
                engine.removeDrawing(selected.id)
                setSelected(null)
              }}
            >
              REMOVE
            </button>
          </OnChart>
        ) : null}
      </div>
      {space ? (
        // the axes stay clear of a housing at the bottom, and of the home indicator
        <div className="col" style={{ flex: 'none', minHeight: Math.max(down, space.bottom), paddingBottom: down && !statsUp ? space.bottom : 0, boxSizing: 'border-box', backgroundColor: 'var(--panel)', ...beside(space.bl, space.br) }}>
          {down && !statsUp ? <QuoteStats inst={symbol} /> : null}
        </div>
      ) : compact && !bare && fit.stats ? (
        <QuoteStats inst={symbol} />
      ) : null}

      {bare?.children(controls)}
      <PickSheet
        open={!!which}
        title="Which order?"
        onClose={() => setWhich(null)}
        options={ordersHere.filter((o) => which?.ids.includes(o.id)).map((o) => ({ id: o.id, label: describeOpenOrder(o), on: false }))}
        onPick={(id) => {
          setWhich(null)
          if (which) dragged(id, which.price)
        }}
      />
      <PickSheet
        open={sheet === 'interval'}
        title="Interval"
        onClose={() => setSheet(null)}
        options={INTERVALS.map((i) => ({ id: i.id, label: i.id, on: i.id === interval }))}
        onPick={(id) => {
          setInterval(id as IntervalId)
          setSheet(null)
        }}
      />
      <PickSheet
        open={sheet === 'type'}
        title="Series type"
        onClose={() => setSheet(null)}
        options={SERIES_TYPES.map((t) => ({ id: t, label: SERIES_LABEL[t], on: engine.getState().seriesType === t }))}
        onPick={(t) => {
          engine.setSeriesType(t as SeriesType)
          setSheet(null)
        }}
      />
      <IndicatorSheet open={sheet === 'ind'} engine={engine} onClose={() => setSheet(null)} />
      <PickSheet
        open={sheet === 'draw'}
        title="Drawing tools"
        onClose={() => setSheet(null)}
        options={[
          ...DRAWING_TYPES.map((t) => ({ id: t, label: TOOL_LABEL[t], on: false })),
          ...(engine.getDrawings().length ? [{ id: '__clear', label: 'Remove all drawings on this symbol', on: false, danger: true }] : [])
        ]}
        onPick={(t) => {
          setSheet(null)
          if (t !== '__clear') return setTool(t as DrawingType)
          setClearing(engine.getDrawings().map((d) => d.id))
        }}
      />
      {clearing ? (
        <ClearSheet
          count={clearing.length}
          symbol={title}
          onClose={() => setClearing(null)}
          onClear={() => {
            setClearing(null)
            // one that came from another device meanwhile was not asked about
            engine.setDrawings(engine.getDrawings().filter((d) => !clearing.includes(d.id)))
            setSelected(null)
            drawings.current?.save()
          }}
        />
      ) : null}
      {note ? (
        <NoteSheet
          note={note}
          onText={(text) => engine.updateDrawing(note.id, { text })}
          onRemove={() => {
            engine.removeDrawing(note.id)
            setNote(null)
          }}
          onClose={() => setNote(null)}
        />
      ) : null}
      <SymbolSearch open={sheet === 'symbol'} mode="select" onClose={() => setSheet(null)} />
    </div>
  )
}

/** Words and actions in the plot's top corner: a line, or more where the pane is too narrow for one. */
function OnChart({ children, testID }: { children: ReactNode; testID?: string }) {
  return (
    <div className="banner" data-testid={testID} style={{ position: 'absolute', left: 8, top: 8, maxWidth: 'calc(100% - 72px)', flexWrap: 'wrap', minHeight: 36, boxSizing: 'border-box', padding: '4px 10px', borderRadius: 3, border: '1px solid var(--line)' }}>
      {children}
    </div>
  )
}

function Last({ inst, room }: { inst: Instrument; room: number }) {
  const q = useQuote(inst.streamerSymbol)
  const fresh = useFresh(inst.streamerSymbol)
  const ch = dayChange(q)
  // the places keep their width while the numbers tick
  const { last, change, percent } = quoteSlots(q)
  const text = barText(useTextScale())
  const show = changeFits(room - (fresh ? 0 : 42), nameOf(inst.symbol, inst.instrumentType), last.widest, change.widest, percent.widest)
  return (
    <span className="row" style={{ gap: 6, whiteSpace: 'nowrap', flex: 'none' }}>
      <span className={fresh ? 'strong' : 'stale'} style={{ fontSize: pt(14), minWidth: slotWidth(last, 14 * text) }}>
        {last.text}
      </span>
      {show === 'none' ? null : (
        <span className={`row ${fresh ? dir(dayChange(q)) : 'stale'}`} style={{ gap: 5, fontSize: pt(12), fontWeight: 600 }}>
          {show === 'all' ? <span style={{ minWidth: slotWidth(change, 12 * text) }}>{change.text}</span> : null}
          <span style={{ minWidth: slotWidth(percent, 12 * text) }}>{percent.text}</span>
        </span>
      )}
      {!fresh ? <span className="lbl stale">stale</span> : null}
    </span>
  )
}

/** They go from every device, and nothing brings them back. The tap that opened it, made twice, answers nothing. */
function ClearSheet({ count, symbol, onClear, onClose }: { count: number; symbol: string; onClear: () => void; onClose: () => void }) {
  const since = useRef(Date.now()).current
  return (
    <UI.Sheet.Root open onOpenChange={(o) => !o && onClose()}>
      <UI.Sheet.Viewport>
        <UI.Sheet.Popup>
          <SheetBody testID="drawings-clear" style={{ padding: 16, gap: 12 }}>
            <SheetTitle>Remove drawings</SheetTitle>
            <span className="strong">{count === 1 ? `Remove the drawing on ${symbol}?` : `Remove all ${count} drawings on ${symbol}?`}</span>
            <span className="muted" style={{ fontSize: pt(12) }}>
              This also removes them from every other device on this server.
            </span>
            <div className="row" style={{ gap: 10 }}>
              <button type="button" className="btn" style={{ flex: 1, minHeight: 48 }} data-testid="drawings-clear-keep" onClick={onClose}>
                Keep
              </button>
              <button
                type="button"
                className="btn btnDanger"
                style={{ flex: 1, minHeight: 48 }}
                data-testid="drawings-clear-confirm"
                onClick={() => {
                  if (Date.now() - since <= 500) return
                  haptic.tap()
                  onClear()
                }}
              >
                Remove
              </button>
            </div>
          </SheetBody>
        </UI.Sheet.Popup>
      </UI.Sheet.Viewport>
    </UI.Sheet.Root>
  )
}

/** Write or change a note. Every letter is on the chart, and saved, as it is typed. */
function NoteSheet({ note, onText, onRemove, onClose }: { note: Drawing; onText: (text: string) => void; onRemove: () => void; onClose: () => void }) {
  // the placeholder a new note is drawn with is not text to edit
  const [text, setText] = useState(note.text === NEW_NOTE ? '' : (note.text ?? ''))
  return (
    <UI.Sheet.Root open onOpenChange={(o) => !o && onClose()}>
      <UI.Sheet.Viewport>
        <UI.Sheet.Popup>
          <SheetBody testID="note-sheet" style={{ padding: 16, gap: 12 }}>
            <SheetTitle>Note</SheetTitle>
            <input
              className="input"
              data-testid="note-text"
              aria-label="Note"
              placeholder="What to remember here"
              autoFocus
              maxLength={200}
              value={text}
              onChange={(e) => {
                const t = (e.target as HTMLInputElement).value
                setText(t)
                onText(t.trim() || NEW_NOTE)
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') onClose()
              }}
            />
            <div className="row" style={{ gap: 10 }}>
              <button type="button" className="btn btnDanger" style={{ flex: 1, minHeight: 48 }} data-testid="note-remove" onClick={onRemove}>
                Remove
              </button>
              <button type="button" className="btn btnPrimary" style={{ flex: 2, minHeight: 48 }} data-testid="note-done" onClick={onClose}>
                Done
              </button>
            </div>
          </SheetBody>
        </UI.Sheet.Popup>
      </UI.Sheet.Viewport>
    </UI.Sheet.Root>
  )
}

export function PickSheet({
  open,
  title,
  options,
  onPick,
  onClose
}: {
  open: boolean
  title: string
  options: { id: string; label: string; on: boolean; danger?: boolean }[]
  onPick: (id: string) => void
  onClose: () => void
}) {
  return (
    <TallSheet open={open} share={0.68} title={title} onClose={onClose}>
      {options.map((o) => (
        <button
          key={o.id}
          type="button"
          className="tr"
          style={{ minHeight: 46, border: 0, borderBottom: '1px solid var(--line)', width: '100%' }}
          onClick={() => {
            haptic.select()
            onPick(o.id)
          }}
        >
          <span className={o.danger ? 'down' : o.on ? 'accent' : ''} style={{ flex: 1, textAlign: 'left', fontSize: pt(14) }}>
            {o.label}
          </span>
          {o.on ? <span className="accent">✓</span> : null}
        </button>
      ))}
    </TallSheet>
  )
}

function IndicatorSheet({ open, engine, onClose }: { open: boolean; engine: ChartEngine; onClose: () => void }) {
  const [rev, setRev] = useState(0)
  const active = useMemo(() => engine.getIndicators(), [engine, rev, open])
  const defs = listIndicators()
  return (
    <TallSheet open={open} share={0.68} title="Indicators" onClose={onClose}>
      {active.length ? <span className="lbl" style={{ padding: '10px 12px 4px' }}>On this chart</span> : null}
      {active.map((a) => {
        const d = defs.find((x) => x.type === a.type)
        return (
          <div key={a.id} className="tr" style={{ minHeight: 46 }}>
            <span className="strong" style={{ flex: 1 }}>
              {d ? d.label({ ...d.defaults, ...a.params }) : a.type}
            </span>
            <button
              type="button"
              className="iconBtn down"
              aria-label={`Remove ${a.type}`}
              onClick={() => {
                engine.removeIndicator(a.id)
                haptic.tap()
                setRev((r) => r + 1)
              }}
            >
              REMOVE
            </button>
          </div>
        )
      })}
      <span className="lbl" style={{ padding: '12px 12px 4px' }}>
        Add
      </span>
      {defs.map((d) => (
        <button
          key={d.type}
          type="button"
          className="tr"
          style={{ minHeight: 44, border: 0, borderBottom: '1px solid var(--line)', width: '100%' }}
          onClick={() => {
            engine.addIndicator(d.type)
            haptic.select()
            setRev((r) => r + 1)
          }}
        >
          <span style={{ flex: 1, textAlign: 'left' }}>{d.name}</span>
          <span className="faint">{d.placement === 'pane' ? 'pane' : 'overlay'}</span>
        </button>
      ))}
    </TallSheet>
  )
}

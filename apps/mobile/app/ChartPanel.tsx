// The chart: @tasty-desk/charts on One's Skia canvas, and nothing round it: its
// controls are the navigation bar's and the bar's (lib/chartHere.ts, lib/intervals.ts).
// Pinch, pan, long-press crosshair, series types, indicators, drawing tools
// (synced per symbol on the server), and the lines of what is held, works or
// is watched (lib/chartLines.ts). An order's line dragged only fills in a
// change, which is reviewed and signed in its own sheet (lib/orderEntry.ts).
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
import { describeOpenOrder } from '@tasty-desk/core/orders'
import { envLabel, orderPrice, type ShownEnv } from '@tasty-desk/core/orderWords'
import { candleKey } from '@tasty-desk/core/quoteCodec'
import { replacements } from '@tasty-desk/core/replaced'
import { nameOf } from '@tasty-desk/core/symbols'
import type { Candle, Order } from '@tasty-desk/core/types'
import { useIsFocused } from 'one'
import { Gestures, useGesture } from 'one/gestures'
import * as UI from 'one/ui'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { brackets } from '../lib/brackets'
import { cachedBars, rememberBars } from '../lib/cache'
import { legendFits } from '../lib/chartFit'
import { chartHere, type ChartControls } from '../lib/chartHere'
import { orderTags, positionTags } from '../lib/chartLines'
import { applyLook, keepLook, matchLook } from '../lib/chartPrefs'
import { chartView } from '../lib/chartView'
import { conn } from '../lib/conn'
import { account } from '../lib/data'
import { bindDrawings } from '../lib/drawings'
import { tradeGate } from '../lib/gate'
import { haptic } from '../lib/haptics'
import { intents } from '../lib/intents'
import { INTERVALS, useInterval, type IntervalId } from '../lib/intervals'
import type { Insets } from '../lib/layout'
import { changePrice, openPosition } from '../lib/orderEntry'
import { orderSheet } from '../lib/orderSheet'
import { sentTo } from '../lib/sent'
import { useSettling } from '../lib/settling'
import { ui } from '../lib/state'
import { useStore } from '../lib/store'
import { useCandles, useQuoteSubs, useTicks } from '../lib/subs'
import { ordersForChart } from '../lib/orderRows'
import { snapLines } from '../lib/ticks'
import { useSize } from './size'
import { useDark } from './theme'
import { TEST_HOOKS } from '../lib/hooks'
import { noCanvas } from '../lib/testing'
import { barText, pt, useTextScale } from '../lib/textScale'
import { useOrders } from '../lib/useOrders'
import { SheetBody, SheetTitle, TallSheet } from './SheetBody'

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

/** Orders on this server go nowhere: its tag in the legend. Live has none. */
const simulated = (env: ShownEnv | undefined) => (env === 'mock' || env === 'sandbox' ? envLabel(env) : undefined)

/** On the ground of every screen (app/theme.css); without a server nothing on it is green or red. */
const DARK = {
  ...darkTheme, background: '#0b0b0c', accent: '#e8a93a', alert: '#e8a93a', selection: '#e8a93a', buy: '#147a50', sell: '#c23541',
  text: '#9a9a9e', textStrong: '#f2f2f2', textFaint: '#66666b', grid: 'rgba(242,242,242,0.05)', sessionShade: 'rgba(255,255,255,0.014)', palette: ['#e8a93a', '#f2f2f2', ...darkTheme.palette.slice(2)]
}
const LIGHT = {
  ...lightTheme, accent: '#8f5e07', alert: '#8f5e07', selection: '#8f5e07', up: '#0f7f54', down: '#cc2834', buy: '#147a50', sell: '#c23541',
  text: '#66666a', textStrong: '#111111', textFaint: '#9a9a9e', grid: 'rgba(17,17,17,0.05)', sessionShade: 'rgba(0,0,0,0.018)', palette: ['#8f5e07', '#111111', ...lightTheme.palette.slice(2)]
}
const grey = <T extends typeof DARK>(t: T, body: string, tag: string): T => ({ ...t, up: body, down: body, buy: tag, sell: tag })
const themeOf = (dark: boolean, live: boolean) => {
  const t = dark ? DARK : LIGHT
  return live ? t : dark ? grey(t, '#7c7c80', '#4a4a4e') : grey(t, '#88888c', '#66666a')
}

const toggleFull = () => {
  haptic.tap('light')
  ui.set((s) => ({ ...s, chartFullscreen: !s.chartFullscreen }))
}

/**
 * The legend's distance from what is above it: the window's edge, or below a
 * clock. With the bars away it may move up beside the housing, never under it.
 */
const topOf = (clear: Insets, full: boolean) => (full ? (clear.top ? clear.top - 4 : 12) : clear.top + 14)

/** `clear`: what of it the system's bars, and a panel over it, cover: the plot runs beneath them, prices and times stay clear. */
export function ChartPanel({ clear: covered, testID = 'chart' }: { clear: Insets; testID?: string }) {
  const symbol = useStore(ui, (s) => s.symbol)
  const title = nameOf(symbol.symbol, symbol.instrumentType)
  const still = useStore(noCanvas)
  const shown = useIsFocused()
  const dark = useDark()
  const full = useStore(ui, (s) => s.chartFullscreen)
  const clear = useMemo(() => ({ ...covered, top: topOf(covered, full) }), [covered, full])
  const c = useStore(conn)
  const online = c.state === 'ready'
  const tags = barText(useTextScale())
  const interval = useInterval(symbol.symbol)
  const [sheet, setSheet] = useState<null | 'ind' | 'draw'>(null)
  const [tool, setTool] = useState<DrawingType | null>(null)
  const [selected, setSelected] = useState<Drawing | null>(null)
  const [note, setNote] = useState<Drawing | null>(null)
  /** the drawings asked about before they all go */
  const [clearing, setClearing] = useState<string[] | null>(null)
  const [refused, setRefused] = useState<string | null>(null)
  /** orders drawn at one spot, one of which was tapped, or dragged to `price`: which one is asked */
  const [which, setWhich] = useState<{ ids: string[]; price?: number } | null>(null)
  const iv = INTERVALS.find((i) => i.id === interval) ?? INTERVALS[1]
  const host = useRef<HTMLDivElement | null>(null)
  const size = useSize(host)
  // what the engine reports
  const on = useRef<ChartCallbacks>({})
  const surface = useMemo(() => {
    const engine = new ChartEngine({
      symbol: title,
      interval: engineInterval(interval),
      session: symbol.instrumentType === 'Future' ? CME_SESSION : US_EQUITY_SESSION,
      theme: themeOf(dark, online),
      look: 'phone',
      legendTag: simulated(c.status?.env),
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
    // it adds up every callback it is given: these once, and they go to this render's handlers
    engine.on({
      onStateChange: () => on.current.onStateChange?.(),
      onDrawingsChange: (list) => on.current.onDrawingsChange?.(list),
      onSelectionChange: (id) => on.current.onSelectionChange?.(id),
      onDrawingDoubleClick: (id) => on.current.onDrawingDoubleClick?.(id),
      onToolDone: (type) => on.current.onToolDone?.(type),
      onOrderDrag: (id, price, at) => on.current.onOrderDrag?.(id, price, at),
      onTap: (tap) => on.current.onTap?.(tap)
    })
    return new SkiaChartSurface(engine, UI.Drawing, { pixelRatio: globalThis.devicePixelRatio || 3 })
    // the engine is rebuilt per symbol and interval; theme changes are applied below
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [symbol.symbol, interval])
  const engine = surface.engine
  const [seriesType, setSeriesType] = useState(engine.getState().seriesType)
  useEffect(() => setSeriesType(engine.getState().seriesType), [engine])

  useEffect(() => engine.setTheme(themeOf(dark, online)), [engine, dark, online])
  useEffect(() => engine.setInsets(clear), [engine, clear])
  useEffect(() => engine.setTitled(full), [engine, full])
  useEffect(() => engine.setTagScale(Math.max(1, tags)), [engine, tags])
  const tag = simulated(c.status?.env)
  useEffect(() => engine.setLegendTag(tag), [engine, tag])
  // a tab out of sight has its effects stopped and its chart kept: only one that
  // another symbol or interval replaced gives its paints back here
  const kept = useRef(surface)
  useEffect(() => {
    if (kept.current !== surface) kept.current.dispose()
    kept.current = surface
    surface.start()
    return () => surface.stop()
  }, [surface])
  useEffect(() => {
    if (size.h) engine.setLegend(legendFits(size.w - clear.left - clear.right, size.h - clear.top - clear.bottom) ? 'always' : 'crosshair')
  }, [engine, size, clear])

  useEffect(() => {
    if (!shown) return
    matchLook(symbol.symbol, engine)
    setSeriesType(engine.getState().seriesType)
  }, [shown, engine, symbol.symbol])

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
  // a chart that gets narrow, or wide, stays where it is
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const view = useMemo(() => chartView(engine, key, size.w > 600 ? 140 : 90), [engine, key])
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

  // what is held and what works
  const acct = useStore(account)
  const gate = tradeGate(c)
  const { working } = useOrders()
  const ordersHere = useMemo(() => ordersForChart(working, symbol.symbol), [working, symbol.symbol])
  const table = useTicks([symbol])
  const followed = useStore(brackets)
  const known = useStore(intents)
  const settling = useSettling(symbol.symbol)
  // a dragged line stays where it was let go until its sheet closes; then the account's prices are drawn again
  const asked = useStore(orderSheet, (s) => s?.kind === 'change')
  const [redraw, setRedraw] = useState(0)
  useEffect(() => {
    if (!asked) setRedraw((n) => n + 1)
  }, [asked])
  useEffect(() => {
    // a line goes to valid prices only, so it stays put until those are known
    const snaps = snapLines(engine, symbol, table)
    const { maybeReplacedBy } = replacements({ orders: acct?.orders ?? [], intents: known })
    const held = { positions: acct?.positions ?? [], working, followed: sentTo(followed, c.pairing?.serverId, c.status?.env), uncertain: (o: Order) => !!maybeReplacedBy(o), settling }
    engine.setPositions(positionTags(symbol.symbol, held))
    engine.setOrders(orderTags(ordersHere, held, gate.canModify && snaps))
  }, [engine, acct, working, ordersHere, symbol, table, followed, known, settling, c.pairing?.serverId, c.status?.env, gate.canModify, redraw])

  const orderOf = (id: string) => ordersHere.find((x) => x.id === id)
  function dragged(id: string, price: number) {
    const o = orderOf(id)
    // the price the line is drawn at, as it is
    if (o) changePrice(o, price)
  }

  useEffect(() => {
    on.current = {
      onStateChange: () => {
        keepLook(symbol.symbol, engine)
        setSeriesType(engine.getState().seriesType)
      },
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
      },
      onTap: ({ kind, ids, again }) => {
        haptic.select()
        const [id] = ids
        if (kind === 'position') {
          const p = acct?.positions.find((x) => x.key === id)
          if (p) openPosition(p, working)
        } else if (kind === 'order') {
          if (ids.length > 1) setWhich({ ids })
          // once for its handle, and again to type a price instead
          else if (again && gate.canModify) {
            const o = orderOf(id!)
            if (o?.editable && orderPrice(o) !== undefined) changePrice(o)
          }
        } else if (kind === 'indicator' || kind === 'more') setSheet('ind')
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

  const gestures = useGesture(useMemo(() => chartGesturePlan(engine, Gestures, undefined, { edge: 16, onPlotDoubleTap: toggleFull }), [engine]))
  useQuoteSubs([symbol.streamerSymbol])

  const toggleTool = () => (tool ? setTool(null) : setSheet('draw'))
  useEffect(() => {
    if (!shown) return
    const mine: ChartControls = {
      seriesType,
      seriesTypes: SERIES_TYPES.map((id) => ({ id, label: SERIES_LABEL[id] })),
      setSeriesType: (type) => engine.setSeriesType(type),
      drawing: !!tool,
      openIndicators: () => setSheet('ind'),
      draw: toggleTool
    }
    chartHere.set(mine)
    return () => chartHere.set((c) => (c === mine ? null : c))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shown, engine, seriesType, tool])

  return (
    <div className="col grow" style={{ overflow: 'hidden' }} data-testid={testID}>
      <div ref={host} style={{ flex: 1, minHeight: 0, position: 'relative' }}>
        <div ref={gestures} data-testid="chart-plot" style={{ position: 'absolute', left: 0, top: 0, right: 0, bottom: 0, touchAction: 'none' }}>
          {size.w > 0 && size.h > 0 && !(TEST_HOOKS && still) ? (
            <UI.Canvas width={size.w} height={size.h} signals={[surface.signal]} draw={(ctx) => surface.draw(ctx as never, size.w, size.h)} />
          ) : null}
        </div>
        {refused ? (
          <OnChart clear={clear} testID="drawing-refused">
            <span className="bannerErr" style={{ flex: 1 }}>{refused}</span>
            <button type="button" className="iconBtn" onClick={() => setRefused(null)} aria-label="Dismiss">
              ✕
            </button>
          </OnChart>
        ) : tool ? (
          <OnChart clear={clear}>
            <span className="accent">{TOOL_LABEL[tool]}</span>
            <span>Tap the points on the chart</span>
          </OnChart>
        ) : selected ? (
          <OnChart clear={clear} testID="drawing-selected">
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
      <PickSheet
        open={!!which}
        title="Which order?"
        onClose={() => setWhich(null)}
        options={ordersHere.filter((o) => which?.ids.includes(o.id)).map((o) => ({ id: o.id, label: describeOpenOrder(o), on: false }))}
        onPick={(id) => {
          setWhich(null)
          if (which?.price !== undefined) dragged(id, which.price)
          else engine.selectLine(id)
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
    </div>
  )
}

/** Words and actions in the plot's top corner: a line, or more where the pane is too narrow for one. */
function OnChart({ clear, children, testID }: { clear: Insets; children: ReactNode; testID?: string }) {
  return (
    <div className="banner" data-testid={testID} style={{ position: 'absolute', left: clear.left + 8, top: clear.top + 8, maxWidth: `calc(100% - ${72 + clear.left + clear.right}px)`, flexWrap: 'wrap', minHeight: 36, boxSizing: 'border-box', padding: '4px 10px', borderRadius: 3, border: '1px solid var(--line)' }}>
      {children}
    </div>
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

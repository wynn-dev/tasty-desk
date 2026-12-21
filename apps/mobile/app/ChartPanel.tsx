// The chart: @tasty-desk/charts on One's Skia canvas. Pinch/pan/long-press
// crosshair, intervals 1m..1M, series types, indicators, drawing tools
// (synced per symbol on the server), position and working-order lines, and
// dragging an order line to change its price (confirmed with Face ID).
import {
  CME_SESSION,
  ChartEngine,
  DRAWING_TYPES,
  SERIES_TYPES,
  US_EQUITY_SESSION,
  darkTheme,
  lightTheme,
  listIndicators,
  type ChartState,
  type Drawing,
  type DrawingType,
  type SeriesType
} from '@tasty-desk/charts'
import { SkiaChartSurface, chartGesturePlan } from '@tasty-desk/charts/skia'
import { candleKey } from '@tasty-desk/core/quoteCodec'
import type { Candle, Instrument, Order } from '@tasty-desk/core/types'
import { Gestures, useGesture } from 'one/gestures'
import * as UI from 'one/ui'
import { useEffect, useMemo, useRef, useState } from 'react'
import { cachedBars, rememberBars } from '../lib/cache'
import { call, clientRef, conn, onServer } from '../lib/conn'
import { account } from '../lib/data'
import { dayChange, dayChangePct, dir, pct, px, signed } from '../lib/format'
import { tradeGate } from '../lib/gate'
import { biometry } from '../lib/device'
import { haptic } from '../lib/haptics'
import { isWorking, replacePrice } from '../lib/orders'
import { readJson, writeJson } from '../lib/persist'
import { useFresh, useQuote } from '../lib/quotes'
import { ui } from '../lib/state'
import { useStore } from '../lib/store'
import { useCandles, useQuoteSubs } from '../lib/subs'
import { QuoteStats } from './QuoteStats'
import { SymbolSearch } from './SymbolSearch'
import { useDark } from './theme'
import { TEST_HOOKS } from '../lib/hooks'
import { noCanvas } from '../lib/testing'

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

interface Prefs {
  interval: IntervalId
  state?: Partial<ChartState>
}

export function ChartPanel({ compact, testID = 'chart' }: { compact?: boolean; testID?: string }) {
  const symbol = useStore(ui, (s) => s.symbol)
  const still = useStore(noCanvas)
  const fullscreen = useStore(ui, (s) => s.chartFullscreen)
  const dark = useDark()
  const prefsKey = `td.chart.${symbol.symbol}`
  const [interval, setIv] = useState<IntervalId>(() => readJson<Prefs>(prefsKey)?.interval ?? '5m')
  const [sheet, setSheet] = useState<null | 'type' | 'ind' | 'draw' | 'symbol'>(null)
  const [tool, setTool] = useState<DrawingType | null>(null)
  const [pendingDrag, setPendingDrag] = useState<{ order: Order; price: number } | null>(null)
  const iv = INTERVALS.find((i) => i.id === interval) ?? INTERVALS[1]
  const host = useRef<HTMLDivElement | null>(null)
  const [size, setSize] = useState({ w: 0, h: 0 })

  useEffect(() => {
    setIv(readJson<Prefs>(prefsKey)?.interval ?? '5m')
  }, [prefsKey])

  const surface = useMemo(() => {
    const engine = new ChartEngine({
      symbol: symbol.symbol,
      interval: engineInterval(interval),
      session: symbol.instrumentType === 'Future' ? CME_SESSION : US_EQUITY_SESSION,
      tickSize: symbol.tickSize ?? 0.01,
      theme: dark ? darkTheme : lightTheme,
      showVolume: true,
      showLastPrice: true,
      showCountdown: true
    })
    const saved = readJson<Prefs>(prefsKey)?.state
    if (saved) engine.setState({ ...saved, interval: engineInterval(interval) })
    else {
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

  // persist look and indicators per symbol (drawings live on the server when it supports them)
  useEffect(() => {
    let t: ReturnType<typeof setTimeout> | null = null
    engine.on({
      onStateChange: () => {
        if (t) clearTimeout(t)
        t = setTimeout(() => {
          const { drawings, ...rest } = engine.getState()
          const serverDrawings = conn.get().features.includes('drawings')
          writeJson(prefsKey, { interval, state: serverDrawings ? rest : { ...rest, drawings } } satisfies Prefs)
        }, 500)
      },
      onToolDone: () => setTool(null)
    })
    return () => {
      if (t) clearTimeout(t)
    }
  }, [engine, prefsKey, interval])

  // bars: cache first, then the server's snapshot and stream
  const key = candleKey(symbol.streamerSymbol, iv.period, false)
  useEffect(() => {
    const bars = cachedBars(key)
    if (bars?.length) {
      engine.setBars(bars)
      engine.showLast(compact ? 90 : 140)
    }
  }, [engine, key, compact])
  const fromTime = useMemo(() => Date.now() - iv.days * 86400_000, [iv.days, symbol.symbol])
  useCandles(symbol.streamerSymbol, iv.period, fromTime, (bars: Candle[], snapshot) => {
    if (snapshot) {
      engine.setBars(bars)
      engine.showLast(compact ? 90 : 140)
      rememberBars(key, bars)
    } else for (const b of bars) engine.updateBar(b)
  })

  // drawings synced per symbol
  const client = useStore(clientRef)
  const features = useStore(conn, (c) => c.features)
  useEffect(() => {
    if (!client || !features.includes('drawings')) return
    let alive = true
    const load = () =>
      call('drawings.get', { symbol: symbol.symbol })
        .then((d) => alive && engine.setDrawings(d.drawings as Drawing[]))
        .catch(() => {})
    void load()
    const offReady = onServer('ready', () => void load())
    const off = onServer('drawings', (d) => {
      if (d.symbol === symbol.symbol) engine.setDrawings(d.drawings as Drawing[])
    })
    let t: ReturnType<typeof setTimeout> | null = null
    engine.on({
      onDrawingsChange: (list) => {
        if (t) clearTimeout(t)
        t = setTimeout(() => void call('drawings.set', { symbol: symbol.symbol, drawings: list }).catch(() => {}), 600)
      }
    })
    return () => {
      alive = false
      off()
      offReady()
      if (t) clearTimeout(t)
    }
  }, [client, features, engine, symbol.symbol])

  // position and working-order lines
  const acct = useStore(account)
  const c = useStore(conn)
  const gate = tradeGate(c)
  const ordersHere = useMemo(
    () => (acct?.orders ?? []).filter((o) => isWorking(o) && o.legs.length === 1 && o.legs[0].symbol === symbol.symbol && (o.price !== undefined || o.stopTrigger !== undefined)),
    [acct, symbol.symbol]
  )
  useEffect(() => {
    const pos = (acct?.positions ?? []).filter((p) => p.symbol === symbol.symbol)
    engine.setPositions(pos.map((p) => ({ id: p.key, price: p.averageOpenPrice, quantity: p.quantity, multiplier: p.multiplier })))
    engine.setOrders(
      ordersHere.map((o) => ({
        id: o.id,
        price: (o.orderType === 'Stop' ? o.stopTrigger : o.price) ?? 0,
        quantity: o.legs[0].remainingQuantity ?? o.legs[0].quantity,
        side: o.legs[0].action.startsWith('Buy') ? 'buy' : 'sell',
        label: o.orderType === 'Limit' ? 'LMT' : o.orderType === 'Stop' ? 'STP' : o.orderType === 'Stop Limit' ? 'STP LMT' : 'MKT',
        draggable: gate.canModify,
        cancellable: false
      }))
    )
    engine.on({
      onOrderDrag: (id, price) => {
        const o = ordersHere.find((x) => x.id === id)
        if (!o) return
        haptic.tap('medium')
        setPendingDrag({ order: o, price })
      }
    })
  }, [engine, acct, ordersHere, symbol.symbol, gate.canModify])

  useEffect(() => {
    engine.setDrawingTool(tool, false)
  }, [engine, tool])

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

  const gestures = useGesture(useMemo(() => chartGesturePlan(engine, Gestures), [engine]))
  useQuoteSubs([symbol.streamerSymbol])

  function setInterval(id: IntervalId) {
    const prefs = readJson<Prefs>(prefsKey)
    writeJson(prefsKey, { ...prefs, interval: id })
    setIv(id)
  }

  return (
    <div className="panel grow" data-testid={testID}>
      <div className="paneHead" style={{ gap: 10 }}>
        <button type="button" className="row" style={{ gap: 8, background: 'transparent', border: 0, padding: 0 }} onClick={() => setSheet('symbol')} aria-label="Change symbol">
          <span className="sym" style={{ fontSize: 15 }} data-testid="chart-symbol">
            {symbol.symbol}
          </span>
          <Last inst={symbol} />
        </button>
        <span className="grow" />
        <button type="button" className="iconBtn" onClick={() => setSheet('type')} aria-label="Series type">
          TYPE
        </button>
        <button type="button" className="iconBtn" onClick={() => setSheet('ind')} aria-label="Indicators">
          IND
        </button>
        <button type="button" className={tool ? 'iconBtn accent' : 'iconBtn'} onClick={() => (tool ? setTool(null) : setSheet('draw'))} aria-label="Drawing tools">
          {tool ? 'DONE' : 'DRAW'}
        </button>
        <button
          type="button"
          className="iconBtn"
          aria-label={fullscreen ? 'Exit full screen' : 'Full screen'}
          data-testid="chart-fullscreen"
          onClick={() => ui.set((s) => ({ ...s, chartFullscreen: !s.chartFullscreen }))}
        >
          {fullscreen ? '✕' : '⤢'}
        </button>
      </div>
      <UI.Scroll axis="x" style={{ flex: 'none', borderBottom: '1px solid var(--line)' }}>
        <div className="row" style={{ gap: 4, padding: '6px 8px' }}>
          {INTERVALS.map((i) => (
            <button
              key={i.id}
              type="button"
              className={i.id === interval ? 'chip chipOn' : 'chip'}
              onClick={() => {
                haptic.select()
                setInterval(i.id)
              }}
              data-testid={`interval-${i.id}`}
            >
              {i.id}
            </button>
          ))}
        </div>
      </UI.Scroll>
      <div ref={host} style={{ flex: 1, minHeight: 0, position: 'relative' }}>
        <div ref={gestures} style={{ position: 'absolute', left: 0, top: 0, right: 0, bottom: 0, touchAction: 'none' }}>
          {size.w > 0 && size.h > 0 && !(TEST_HOOKS && still) ? (
            <UI.Canvas width={size.w} height={size.h} signals={[surface.signal]} draw={(ctx) => surface.draw(ctx as never, size.w, size.h)} />
          ) : null}
        </div>
        {tool ? (
          <div className="banner" style={{ position: 'absolute', left: 8, top: 8, borderRadius: 3, border: '1px solid var(--line)' }}>
            <span className="accent">{TOOL_LABEL[tool]}</span>
            <span>Tap the points on the chart</span>
          </div>
        ) : null}
      </div>
      {!compact || fullscreen ? null : <QuoteStats inst={symbol} />}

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
          { id: '__clear', label: 'Remove all drawings on this symbol', on: false, danger: true }
        ]}
        onPick={(t) => {
          setSheet(null)
          if (t === '__clear') engine.setDrawings([])
          else setTool(t as DrawingType)
        }}
      />
      <SymbolSearch open={sheet === 'symbol'} mode="select" onClose={() => setSheet(null)} />
      <OrderDragSheet
        drag={pendingDrag}
        reason={gate.canModify ? undefined : gate.reason}
        onDone={() => {
          setPendingDrag(null)
          // redraw the lines from the account (snaps back unless the change went through)
          account.set((a) => (a ? { ...a } : a))
        }}
      />
    </div>
  )
}

function Last({ inst }: { inst: Instrument }) {
  const q = useQuote(inst.streamerSymbol)
  const fresh = useFresh(inst.streamerSymbol)
  const ch = dayChange(q)
  return (
    <span className="row" style={{ gap: 6 }}>
      <span className={fresh ? 'strong' : 'stale'} style={{ fontSize: 14 }}>
        {px(q?.last)}
      </span>
      <span className={fresh ? dir(ch) : 'stale'} style={{ fontSize: 12, fontWeight: 600 }}>
        {signed(ch)} {pct(dayChangePct(q))}
      </span>
      {!fresh ? <span className="lbl stale">stale</span> : null}
    </span>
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
    <UI.Sheet.Root open={open} onOpenChange={(o) => !o && onClose()} snapPoints={[0.6, 0.92]}>
      <UI.Sheet.Viewport>
        <UI.Sheet.Popup>
          <div className="td sheetBody">
            <div className="paneHead">
              <UI.Sheet.Title>
                <span className="lbl">{title}</span>
              </UI.Sheet.Title>
            </div>
            <div className="col scroll">
              {options.map((o) => (
                <button
                  key={o.id}
                  type="button"
                  className="tr"
                  style={{ height: 46, border: 0, borderBottom: '1px solid var(--line)', width: '100%' }}
                  onClick={() => {
                    haptic.select()
                    onPick(o.id)
                  }}
                >
                  <span className={o.danger ? 'down' : o.on ? 'accent' : ''} style={{ flex: 1, textAlign: 'left', fontSize: 14 }}>
                    {o.label}
                  </span>
                  {o.on ? <span className="accent">✓</span> : null}
                </button>
              ))}
            </div>
          </div>
        </UI.Sheet.Popup>
      </UI.Sheet.Viewport>
    </UI.Sheet.Root>
  )
}

function IndicatorSheet({ open, engine, onClose }: { open: boolean; engine: ChartEngine; onClose: () => void }) {
  const [rev, setRev] = useState(0)
  const active = useMemo(() => engine.getIndicators(), [engine, rev, open])
  const defs = listIndicators()
  return (
    <UI.Sheet.Root open={open} onOpenChange={(o) => !o && onClose()} snapPoints={[0.7, 0.95]}>
      <UI.Sheet.Viewport>
        <UI.Sheet.Popup>
          <div className="td sheetBody">
            <div className="paneHead">
              <UI.Sheet.Title>
                <span className="lbl">Indicators</span>
              </UI.Sheet.Title>
            </div>
            <div className="col scroll">
              {active.length ? <span className="lbl" style={{ padding: '10px 12px 4px' }}>On this chart</span> : null}
              {active.map((a) => {
                const d = defs.find((x) => x.type === a.type)
                return (
                  <div key={a.id} className="tr" style={{ height: 46 }}>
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
                  style={{ height: 44, border: 0, borderBottom: '1px solid var(--line)', width: '100%' }}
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
            </div>
          </div>
        </UI.Sheet.Popup>
      </UI.Sheet.Viewport>
    </UI.Sheet.Root>
  )
}

/** Confirm a dragged order line: shows old and new price, then Face ID. */
function OrderDragSheet({ drag, reason, onDone }: { drag: { order: Order; price: number } | null; reason?: string; onDone: () => void }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    setError(null)
    setBusy(false)
  }, [drag])
  if (!drag) return null
  const o = drag.order
  const old = o.orderType === 'Stop' ? o.stopTrigger : o.price
  return (
    <UI.Sheet.Root open onOpenChange={(v) => !v && !busy && onDone()} snapPoints={[0.42]}>
      <UI.Sheet.Viewport>
        <UI.Sheet.Popup>
          <div className="td sheetBody" style={{ padding: 16, gap: 12 }}>
            <UI.Sheet.Title>
              <span className="lbl">Change working order</span>
            </UI.Sheet.Title>
            <span className="strong" style={{ fontSize: 15 }}>
              {o.legs[0].action.toUpperCase()} {o.legs[0].remainingQuantity ?? o.legs[0].quantity} {o.legs[0].symbol}
            </span>
            <span style={{ fontSize: 22, fontWeight: 700 }}>
              <span className="muted">{px(old)}</span> → <span className="accent">{px(drag.price)}</span>
            </span>
            {reason ? <span className="bannerWarn">{reason}</span> : null}
            {error ? <span className="down">{error}</span> : null}
            <div className="row" style={{ gap: 10 }}>
              <button type="button" className="btn" style={{ flex: 1 }} disabled={busy} onClick={onDone}>
                Keep {px(old)}
              </button>
              <button
                type="button"
                className="btn btnPrimary"
                style={{ flex: 2 }}
                disabled={busy || !!reason}
                data-testid="drag-confirm"
                onClick={async () => {
                  setBusy(true)
                  setError(null)
                  try {
                    const r = await replacePrice(o, drag.price)
                    if (!r.ok) throw new Error(r.error ?? 'Rejected')
                    haptic.success()
                    onDone()
                  } catch (e) {
                    haptic.error()
                    setError((e as Error).message)
                    setBusy(false)
                  }
                }}
              >
                Change to {px(drag.price)} · {biometry().name}
              </button>
            </div>
          </div>
        </UI.Sheet.Popup>
      </UI.Sheet.Viewport>
    </UI.Sheet.Root>
  )
}

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  CME_SESSION,
  DEFAULT_SYMBOL_STATE,
  isSymbolState,
  mergeSymbolState,
  newId,
  SERIES_TYPES,
  US_EQUITY_SESSION,
  type AlertLine,
  type ChartEngine,
  type CrosshairInfo,
  type DrawingType,
  type IndicatorConfig,
  type MagnetMode,
  type OrderLine,
  type SharedCrosshair,
  type SeriesType,
  type SymbolChartState
} from '@tasty-desk/charts'
import { chartStateKey, instrumentTypeOfSymbol } from '@tasty-desk/core/symbols'
import { createDomChart, type DomChart } from '@tasty-desk/charts/dom'
import { positionLines } from '@tasty-desk/core/pnl'
import type { CancelTarget } from '@shared/cancels'
import { candleKey } from '@shared/ipc'
import { intentTerms } from '@shared/terms'
import { describeOpenOrder } from '@tasty-desk/core/orders'
import { nameOfSymbol } from '@shared/symbols'
import type { Order, OrderIntent, OrderType, TimeInForce } from '@shared/types'
import { tasty } from '../api'
import { openAlerts } from '../components/Alerts'
import { CancelDialog } from '../components/CancelDialog'
import { Confirm } from '../components/Confirm'
import { Modal } from '../components/Modal'
import { cleanError, Empty, Icon, LinkPicker, Seg, SymbolInput, Toolbar } from '../components/common'
import { fmtExact, fmtPrice } from '../format'
import { ENV_NAME, frozenPrice } from '../orders'
import { lookBox, useLook } from '../look'
import { putIntent, setLinked, testHooks, useAccount, useAlerts, useDraft, useIntents, useLinked, useLock, useOffline, useSettings, useStatus, useStop, useWorkingOrders } from '../store/app'
import { useInstruments } from '../store/instruments'
import { cancelTrailingFlush, scheduleTrailingFlush } from '../store/quotes'
import { getUserState, onUserState, setUserState } from '../store/userState'
import { onUndo } from '../undo'
import { AlertAtPrice, onTick } from './chart/AlertAtPrice'
import { chartThemes } from './chart/chartThemes'
import { menuPlace } from '../components/ContextMenu'
import { chartMenuPlace, openChartMenu, type ChartNow } from './chart/chartMenu'
import { DrawingRail, IndicatorMenu } from './chart/ChartTools'
import { shareCrosshair } from './chart/crosshairs'
import { applySetup, isSetup, lastSetup, pickSetup, setupOf, type ChartSetup } from './chart/setup'
import {
  FAVORITE_INTERVALS,
  INTERVAL_LABEL,
  INTERVALS,
  lookbackFrom,
  MonthBuilder,
  normalizeInterval,
  orderLines,
  serverPeriod,
  type ChartInterval
} from './chart/data'
import { useNoChanges } from './Orders'
import type { BaseParams, PanelProps } from './types'

export interface ChartParams extends BaseParams {
  period?: string
  /** regular trading hours only (extended hours off) */
  rth?: boolean
  symbol?: string
  streamer?: string
  tick?: number
  magnet?: MagnetMode
  compare?: { symbol: string; streamer: string } | null
  /** indicators, series type and scale; missing until the chart first shows or gets some */
  setup?: ChartSetup
}

const SERIES_LABEL: Record<SeriesType, string> = {
  candles: 'Candles',
  hollow: 'Hollow candles',
  'heikin-ashi': 'Heikin Ashi',
  bars: 'OHLC bars',
  line: 'Line',
  area: 'Area',
  baseline: 'Baseline'
}

const MORE_INTERVALS = INTERVALS.filter((i) => !FAVORITE_INTERVALS.includes(i))
const sessionFor = (streamer: string | undefined) => (streamer?.startsWith('/') ? CME_SESSION : US_EQUITY_SESSION)

/** a dragged order line, waiting for its review and confirmation */
type Pending = { order: Order; price: number; from?: number }

/** Several orders are drawn at one spot: the owner says which one is meant. */
function WhichOrder({ orders, onPick, onKeep }: { orders: Order[]; onPick: (o: Order) => void; onKeep: () => void }) {
  return (
    <Modal className="confirm-dialog" label="Which order?" onEscape={onKeep} onBackdrop={onKeep}>
      <h2>Which order?</h2>
      <p className="muted">{orders.length ? 'These orders are at the same place on the chart.' : 'None of these orders is still working.'}</p>
      <div className="order-choice">
        {orders.map((o) => (
          <button key={o.id} onClick={() => onPick(o)}>
            {describeOpenOrder(o)}
          </button>
        ))}
      </div>
      <div className="modal-actions">
        <span className="spacer" />
        <button data-safe onClick={onKeep}>
          Keep
        </button>
      </div>
    </Modal>
  )
}

export function Chart({ params, update, setTitle }: PanelProps<ChartParams>) {
  const linked = useLinked(params.link)
  const status = useStatus()
  const settings = useSettings()
  const lock = useLock()
  const { positions } = useAccount()
  const orders = useWorkingOrders()
  const symbol = linked?.symbol ?? params.symbol
  const streamer = linked?.streamerSymbol ?? params.streamer
  // A row of the watchlist brings no tick, and a future's is not a cent.
  const own = linked ? linked.tickSize : params.tick
  const known = useInstruments(own === undefined && symbol?.startsWith('/') ? [symbol] : []).get(symbol ?? '')
  const tick = own ?? known?.tickSize
  const interval = normalizeInterval(params.period)
  const rth = !!params.rth
  const compare = params.compare ?? null
  const magnet = params.magnet ?? 'off'

  const panelRef = useRef<HTMLDivElement>(null)
  const hostRef = useRef<HTMLDivElement>(null)
  const domRef = useRef<DomChart | null>(null)
  const [engine, setEngine] = useState<ChartEngine | null>(null)
  const [tool, setTool] = useState<DrawingType | null>(null)
  const [selected, setSelected] = useState<string | null>(null)
  const [ui, setUi] = useState({ indicators: [] as IndicatorConfig[], seriesType: 'candles' as SeriesType, mode: 'normal', auto: true, drawings: 0 })
  const [loading, setLoading] = useState(true)
  const [staleBars, setStaleBars] = useState(false)
  /** open, also on the settings of the indicator with that id */
  const [indMenu, setIndMenu] = useState<boolean | string>(false)
  const [comparing, setComparing] = useState(false)
  const [pending, setPending] = useState<Pending | null>(null)
  /** several orders at one spot: which one to move to `price`, or to cancel */
  const [ask, setAsk] = useState<{ ids: string[]; price?: number } | null>(null)
  useDraft(!!pending || ask?.price !== undefined)
  const [cancelling, setCancelling] = useState<CancelTarget[] | null>(null)
  /** server review of a dragged order line: the exact change Confirm will send */
  const [review, setReview] = useState<{ for: Pending; intent?: OrderIntent; error?: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const offline = useOffline()
  const stop = useStop(review?.intent ? [review.intent.id] : [])
  const [notice, setNotice] = useState<string | null>(null)
  /** `fresh`: the words of a note just placed */
  const [editText, setEditText] = useState<{ id: string; text: string; fresh?: boolean } | null>(null)
  const [latestInView, setLatestInView] = useState(true)

  const stateKey = useRef<string | null>(null)
  const applying = useRef(false)
  /** the symbol's saved state as last seen, with the drawings the engine took from it */
  const lastSaved = useRef(DEFAULT_SYMBOL_STATE)
  /** hears of the symbol's state saved elsewhere */
  const hear = useRef<((v: unknown) => void) | undefined>(undefined)
  /** the setup as it was last seen; `own` once it is saved with the panel */
  const setup = useRef({ text: '', own: false })
  const saveTimer = useRef<number | null>(null)
  const crosshair = useRef<{ time: number; price: number; pane: number } | null>(null)
  const shareTo = useRef<(at: SharedCrosshair | null) => void>(() => {})
  const ordersRef = useRef(orders)
  ordersRef.current = orders
  const linesRef = useRef<OrderLine[]>([])
  const alertsRef = useRef<AlertLine[]>([])
  const crosshairMoved = useRef<(info: CrosshairInfo | null) => void>(() => {})

  useEffect(() => setTitle(symbol ? `${nameOfSymbol(symbol)} · ${INTERVAL_LABEL[interval]}` : 'Chart'), [symbol, interval, setTitle])

  // ---------------------------------------------------------------- persistence
  // Indicators, series type and scale stay with the panel (its params, in the layout). Drawings stay with the
  // symbol, in chart/<symbol> on the server, which the owner's other devices share. Earlier versions kept both
  // there: what else it holds is left as it is, for them and for a chart that has no setup of its own yet.

  const refreshUi = useCallback(() => {
    const e = domRef.current?.engine
    if (!e) return
    const next = { indicators: e.getIndicators(), seriesType: e.seriesType, mode: e.mainScale.mode, auto: e.mainScale.autoScale, drawings: e.getDrawings().length }
    setUi((prev) => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next))
  }, [])

  const saveNow = useCallback(() => {
    if (saveTimer.current !== null) clearTimeout(saveTimer.current)
    saveTimer.current = null
    const e = domRef.current?.engine
    const key = stateKey.current
    if (!e || !key) return
    const base = lastSaved.current
    const s = { ...base, drawings: e.getDrawings() }
    if (JSON.stringify(s.drawings) === JSON.stringify(base.drawings)) return
    lastSaved.current = s
    setUserState(key, s, base, hear.current)
  }, [])

  /** The engine changes without that being an edit made here. */
  const quietly = useCallback(
    (change: () => void) => {
      applying.current = true
      try {
        change()
      } finally {
        applying.current = false
      }
      refreshUi()
    },
    [refreshUi]
  )

  /** Save the setup with the panel if it is another one than before. */
  const keepSetup = useCallback(
    (e: ChartEngine) => {
      const s = setupOf(e)
      const text = JSON.stringify(s)
      if (text === setup.current.text) return
      setup.current = { text, own: true }
      update({ setup: s })
      lastSetup.current = s
    },
    [update]
  )

  /**
   * A chart from before panels had a setup keeps what it shows: the one saved with its symbol, else its own as
   * it is. Settled with the first symbol it opens on, so that no later symbol or device changes it.
   */
  const adoptSetup = useCallback(
    (e: ChartEngine, saved: unknown) => {
      if (setup.current.own) return
      if (isSymbolState(saved)) quietly(() => applySetup(e, pickSetup(saved)))
      const s = setupOf(e)
      setup.current = { text: JSON.stringify(s), own: true }
      update({ setup: s })
      lastSetup.current ??= s
    },
    [quietly, update]
  )

  /** Move an order to `price`, or cancel it. */
  const start = (o: Order, price?: number) => {
    setAsk(null)
    if (price === undefined) setCancelling([{ accountNumber: o.accountNumber, orderId: o.id }])
    else setPending({ order: o, price, from: o.orderType === 'Stop' ? o.stopTrigger : o.price })
  }
  /** The orders drawn where the chart was pressed: with more than one, never guess which. */
  const pick = (ids: string[], price?: number) => {
    const at = ids.flatMap((id) => ordersRef.current.find((x) => x.id === id) ?? [])
    if (at.length > 1) setAsk({ ids, price })
    else if (at.length) start(at[0], price)
    else domRef.current?.engine.setOrders(linesRef.current)
  }

  // ---------------------------------------------------------------- price alerts (never an order)

  const { alerts, locked } = useAlerts()
  // until a future's tick is known, a price here could be one that never trades: the list takes a typed one
  const alertsLocked = locked || (symbol?.startsWith('/') && own === undefined && !known ? `Looking up the prices ${symbol} trades at` : undefined)
  const on = symbol && streamer ? { symbol, streamerSymbol: streamer, instrumentType: linked?.instrumentType ?? instrumentTypeOfSymbol(symbol), tickSize: tick } : undefined
  const setAlert = (price: number) => {
    if (on) tasty.addAlert({ symbol: on.symbol, instrumentType: on.instrumentType, streamerSymbol: on.streamerSymbol, price }).catch((e) => setNotice(cleanError(e)))
  }

  // Engine callbacks read the latest closures through this ref.
  const handlers = useRef({
    stateChange: () => {},
    orderDrag: (_id: string, _price: number, _at: string[]) => {},
    orderCancel: (_ids: string[]) => {},
    alertDrag: (_id: string, _price: number) => {},
    alertAt: (_price: number | undefined) => {},
    editText: (_id: string) => {}
  })
  handlers.current = {
    stateChange: () => {
      refreshUi()
      const e = domRef.current?.engine
      if (applying.current || !e) return
      keepSetup(e)
      if (!stateKey.current) return
      if (saveTimer.current !== null) clearTimeout(saveTimer.current)
      saveTimer.current = window.setTimeout(saveNow, 250)
    },
    orderDrag: (_id, price, at) => pick(at, price),
    orderCancel: (ids) => pick(ids),
    alertDrag: (id, price) => {
      tasty.moveAlert(id, price).catch((e) => {
        // back to where it is
        engine?.setAlerts(alertsRef.current)
        setNotice(cleanError(e))
      })
    },
    alertAt: (price) => (price === undefined || alertsLocked ? openAlerts(hostRef.current, on) : setAlert(price)),
    editText: (id) => {
      const d = domRef.current?.engine.getDrawings().find((x) => x.id === id)
      if (d?.type === 'text') setEditText({ id, text: d.text ?? '' })
    }
  }

  // ---------------------------------------------------------------- engine lifetime

  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    const dom = createDomChart(host, {
      theme: chartThemes[lookBox.get()],
      interval,
      symbol: symbol ?? '',
      session: sessionFor(streamer),
      tickSize: tick ?? 0.01,
      magnet,
      onStateChange: () => handlers.current.stateChange(),
      onOrderDrag: (id, price, at) => handlers.current.orderDrag(id, price, at),
      onOrderCancel: (ids) => handlers.current.orderCancel(ids),
      onAlertDrag: (id, price) => handlers.current.alertDrag(id, price),
      onSelectionChange: (id) => setSelected(id),
      onLatestInView: setLatestInView,
      onToolDone: (type) => {
        setTool(null)
        if (type === 'text') {
          const id = dom.engine.selectedDrawing
          if (id) setEditText({ id, text: '', fresh: true })
        }
      },
      onCrosshairMove: (info) => {
        crosshair.current = info && { time: info.time, price: info.price, pane: info.pane }
        shareTo.current(info && { time: info.time, daily: info.daily, price: info.pane === 0 ? info.line : undefined })
        crosshairMoved.current(info)
      },
      onDrawingDoubleClick: (id) => handlers.current.editText(id)
    })
    domRef.current = dom
    const own = isSetup(params.setup)
    if (own) {
      quietly(() => applySetup(dom.engine, params.setup!))
      lastSetup.current ??= params.setup
    }
    setup.current = { text: JSON.stringify(setupOf(dom.engine)), own }
    if (testHooks()) Object.assign(host, { __chart: dom, __engine: dom.engine })

    // TradingView-style shortcuts. Escape and Delete are the engine's own.
    const onKey = (e: KeyboardEvent) => {
      const eng = dom.engine
      if (e.altKey && !e.metaKey && !e.ctrlKey) {
        const n = eng.series.length
        const at = crosshair.current && crosshair.current.pane === 0 ? crosshair.current : n ? { time: eng.series.time[n - 1]!, price: eng.series.close[n - 1]! } : null
        const snap = (p: number) => Math.round(p / eng.tickSize) * eng.tickSize
        const place = (type: DrawingType) => at && eng.addDrawing({ id: newId('d'), type, points: [{ time: at.time, price: snap(at.price) }] })
        const arm = (type: DrawingType) => {
          eng.setDrawingTool(type)
          setTool(type)
        }
        const actions: Record<string, () => void> = {
          KeyA: () => handlers.current.alertAt(crosshair.current?.pane === 0 ? onTick(eng, crosshair.current.price) : undefined),
          KeyH: () => place('hline'),
          KeyJ: () => place('hray'),
          KeyV: () => place('vline'),
          KeyT: () => arm('trend'),
          KeyF: () => arm('fib-retracement'),
          KeyR: () => arm('rect')
        }
        const act = actions[e.code]
        if (act) {
          e.preventDefault()
          act()
        }
        return
      }
      // keep the rail in step with Escape inside the engine
      queueMicrotask(() => setTool(eng.drawingTool))
    }
    dom.element.addEventListener('keydown', onKey)
    menuPlace(dom.element, dom.element, (pointer) => chartMenuPlace(dom.engine, host, pointer))
    setEngine(dom.engine)
    return () => {
      saveNow()
      dom.element.removeEventListener('keydown', onKey)
      dom.destroy()
      domRef.current = null
    }
    // The engine lives as long as the panel; later changes go through the effects below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const look = useLook()
  useEffect(() => engine?.setTheme(chartThemes[look]), [engine, look])

  // symbol, session, tick size
  useEffect(() => {
    if (!engine) return
    engine.setSymbol(symbol ?? '')
    engine.setSession(sessionFor(streamer))
    engine.setTickSize(tick ?? 0.01)
  }, [engine, symbol, streamer, tick])

  // drawings follow the symbol (and the owner's other devices)
  useEffect(() => {
    if (!engine || !symbol) return
    saveNow()
    const key = chartStateKey(symbol)
    stateKey.current = key
    const show = (s: SymbolChartState) => {
      quietly(() => engine.setDrawings(s.drawings))
      lastSaved.current = { ...s, drawings: engine.getDrawings() }
    }
    const v = getUserState(key)
    adoptSetup(engine, v)
    // another symbol has other prices
    quietly(() => engine.panes.forEach((_, k) => engine.setAutoScale(true, k)))
    show(isSymbolState(v) ? v : DEFAULT_SYMBOL_STATE)
    const onSaved = (next: unknown) => {
      if (next !== undefined && !isSymbolState(next)) return
      const remote = next ?? DEFAULT_SYMBOL_STATE
      // An update can arrive during the 250 ms before our edit is saved.
      const mine = { ...lastSaved.current, drawings: engine.getDrawings() }
      const merged = mergeSymbolState(lastSaved.current, mine, remote)
      show(merged)
      if (JSON.stringify(merged) !== JSON.stringify(remote)) setUserState(key, merged, remote, onSaved)
    }
    hear.current = onSaved
    const off = onUserState(key, onSaved)
    return () => {
      off()
      saveNow()
      stateKey.current = null
    }
  }, [engine, symbol, adoptSetup, quietly, saveNow])

  const group = params.link !== 'none' && symbol ? `${params.link}/${symbol}` : null
  useEffect(() => {
    if (!engine || !group) return
    const { show, leave } = shareCrosshair(group, engine)
    shareTo.current = show
    return () => {
      shareTo.current = () => {}
      leave()
    }
  }, [engine, group])

  // Undo and redo of drawings. Orders and their lines are no part of it.
  useEffect(() => (engine && panelRef.current ? onUndo(panelRef.current, (what) => void engine[what]()) : undefined), [engine])

  // bars
  useEffect(() => {
    if (!engine || !streamer) return
    engine.setInterval(interval)
    const period = serverPeriod(interval)
    const key = candleKey(streamer, period, rth)
    const months = interval === '1M' ? new MonthBuilder() : null
    setLoading(true)
    const pendingBars = new Map<number, import('@shared/types').Candle>()
    const flushBars = () => {
      if (!pendingBars.size) return
      for (const b of pendingBars.values()) engine.updateBar(b)
      pendingBars.clear()
    }
    const off = tasty.on('candles', (u) => {
      if (u.key !== key) return
      if (u.snapshot) {
        pendingBars.clear()
        cancelTrailingFlush(flushBars)
        engine.setBars(months ? months.set(u.candles) : u.candles)
        setLoading(false)
        setStaleBars(!!u.stale)
        return
      }
      // Older bars count too: missed ones after an outage, and corrections.
      for (const b of months ? months.update(u.candles) : u.candles) pendingBars.set(b.time, b)
      if (pendingBars.size) scheduleTrailingFlush(flushBars)
    })
    tasty.subscribeCandles(streamer, period, lookbackFrom(interval), rth)
    return () => {
      off()
      cancelTrailingFlush(flushBars)
      pendingBars.clear()
      tasty.unsubscribeCandles(streamer, period, rth)
    }
  }, [engine, streamer, interval, rth, status?.sessionId])

  // compare symbol (one, in percent)
  useEffect(() => {
    if (!engine || !compare?.streamer) return
    const period = serverPeriod(interval)
    const key = candleKey(compare.streamer, period, rth)
    const months = interval === '1M' ? new MonthBuilder() : null
    const off = tasty.on('candles', (u) => {
      if (u.key !== key) return
      if (u.snapshot) engine.setCompare(months ? months.set(u.candles) : u.candles, { symbol: compare.symbol })
      else for (const b of months ? months.update(u.candles) : u.candles) engine.updateCompareBar(b)
    })
    tasty.subscribeCandles(compare.streamer, period, lookbackFrom(interval), rth)
    return () => {
      off()
      tasty.unsubscribeCandles(compare.streamer, period, rth)
      engine.setCompare(null)
    }
  }, [engine, compare?.streamer, compare?.symbol, interval, rth, status?.sessionId])

  // ---------------------------------------------------------------- trading overlays

  const rights = { canModify: !!status?.server?.permissions.includes('modify'), readOnly: !!settings?.readOnly, locked: !!lock?.locked }
  const posLines = useMemo(() => positionLines(positions, symbol, streamer), [positions, symbol, streamer])
  const ordLines = useMemo(() => orderLines(orders, symbol, rights), [orders, symbol, rights.canModify, rights.readOnly, rights.locked]) // eslint-disable-line react-hooks/exhaustive-deps
  const posKey = JSON.stringify(posLines)
  const ordKey = JSON.stringify(ordLines)
  linesRef.current = ordLines
  useEffect(() => engine?.setPositions(posLines), [engine, posKey]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => engine?.setOrders(ordLines), [engine, ordKey]) // eslint-disable-line react-hooks/exhaustive-deps
  const alertLines = alerts.filter((a) => !a.reached && a.streamerSymbol === streamer).map((a): AlertLine => ({ id: a.id, price: a.price, draggable: !alertsLocked }))
  const alertKey = JSON.stringify(alertLines)
  alertsRef.current = alertLines
  useEffect(() => engine?.setAlerts(alertsRef.current), [engine, alertKey])

  useEffect(() => {
    if (!notice) return
    const t = setTimeout(() => setNotice(null), 8000)
    return () => clearTimeout(t)
  }, [notice])

  // A dragged order line is reviewed by the server first (a replace intent with
  // its dry-run); Confirm then sends exactly that reviewed change.
  useEffect(() => {
    if (!pending) return setReview(null)
    const p = pending
    const o = p.order
    let live = true
    setReview({ for: p })
    tasty
      .preview({
        accountNumber: o.accountNumber,
        operation: 'replace',
        orderId: o.id,
        changes: {
          orderType: o.orderType as OrderType,
          timeInForce: o.timeInForce as TimeInForce,
          price: o.orderType === 'Stop' ? undefined : p.price,
          priceEffect: o.priceEffect,
          stopTrigger: o.orderType === 'Stop' ? p.price : o.stopTrigger,
          gtcDate: o.gtcDate
        },
        clientRequestId: crypto.randomUUID()
      })
      .then(
        (i) => live && setReview({ for: p, intent: i.outcome === 'reviewed' ? i : undefined, error: i.outcome === 'reviewed' ? undefined : i.error ?? 'The change did not pass review' }),
        (e) => live && setReview({ for: p, error: cleanError(e) })
      )
    return () => {
      live = false
    }
  }, [pending])

  /** Send the reviewed change. What came of it is in the app's results; a line that did not move goes back. */
  const settle = async (terms: string) => {
    const p = pending
    if (!p || !engine || busy) return
    setBusy(true)
    try {
      const it = review?.for === p ? review.intent : undefined
      if (!it) return
      const r = await tasty.submitIntent({ intentId: it.id, accountNumber: it.accountNumber }, terms)
      putIntent(r)
      if (r.outcome !== 'accepted' && r.outcome !== 'pending') engine.setOrders(linesRef.current)
    } catch {
      engine.setOrders(linesRef.current)
    } finally {
      setBusy(false)
      setPending(null)
      setReview(null)
    }
  }

  // A pending change is about one order as it was: if that order
  // changes, goes away, or the chart moves to another symbol, it is void (H13).
  const pendingSymbol = useRef<string | undefined>(undefined)
  useEffect(() => {
    if (!pending) {
      pendingSymbol.current = undefined
      return
    }
    if (pendingSymbol.current === undefined) pendingSymbol.current = symbol
    // While it is being sent, the order changing is the expected result.
    if (busy) return
    const o = pending.order
    const cur = orders.find((x) => x.accountNumber === o.accountNumber && x.id === o.id)
    const same = !!cur && cur.status === o.status && cur.price === o.price && cur.stopTrigger === o.stopTrigger && cur.orderType === o.orderType
    if (same && pendingSymbol.current === symbol) return
    setPending(null)
    setReview(null)
    engine?.setOrders(linesRef.current)
    setNotice(`The change of #${o.id} on ${o.accountNumber} was not sent: the order changed (or the chart moved) before you confirmed.`)
  }, [pending, orders, symbol, engine, busy])

  const keep = () => {
    // Put a dragged line back where the order really is.
    engine?.setOrders(linesRef.current)
    setPending(null)
    setAsk(null)
  }

  // ---------------------------------------------------------------- toolbar actions

  const focusChart = () => domRef.current?.element.focus({ preventScroll: true })
  const pickTool = (t: DrawingType | null) => {
    engine?.setDrawingTool(t)
    setTool(t)
    focusChart()
  }
  const setText = () => editText && engine?.updateDrawing(editText.id, { text: editText.text || 'Note' }, { sameStep: editText.fresh })
  /** The note's field closes, and its chart is selected again. */
  const closeText = () => {
    setEditText(null)
    requestAnimationFrame(() => document.activeElement === document.body && focusChart())
  }
  const cycleMagnet = () => {
    const next: MagnetMode = magnet === 'off' ? 'weak' : magnet === 'weak' ? 'strong' : 'off'
    engine?.setMagnet(next)
    update({ magnet: next })
  }
  const noChanges = useNoChanges()
  const menuRef = useRef<ChartNow>(null!)
  menuRef.current = {
    engine: domRef.current?.engine, symbol, streamer, link: params.link, linked, orders, stale: staleBars || loading, comparing: !!compare, noChanges,
    onCancel: pick,
    noAlerts: alertsLocked,
    onAlert: (price) => handlers.current.alertAt(price),
    onSettings: setIndMenu,
    onEditText: (id) => handlers.current.editText(id),
    onToolOff: () => pickTool(null)
  }
  const live = status?.env === 'production'
  // The confirmation is about the reviewed intent: its own price, account and environment (H13).
  const reviewedChange = pending && review?.for === pending ? review.intent : undefined
  const pendingLive = reviewedChange ? reviewedChange.env === 'production' : live
  // A server update can expire a review early without changing the order.
  const intents = useIntents()
  const expired = reviewedChange && intents.get(reviewedChange.id)?.outcome === 'expired'
  useEffect(() => {
    if (!reviewedChange || busy) return
    const expire = () => {
      keep()
      setNotice('The price change review expired. Nothing was sent. Drag the line again to review a new price.')
    }
    if (expired) return expire()
    const timer = setTimeout(expire, reviewedChange.expiresAt - Date.now())
    return () => clearTimeout(timer)
  }, [reviewedChange, expired, busy, engine])

  return (
    <div className="panel chart-panel" ref={panelRef}>
      <Toolbar>
        <LinkPicker value={params.link} onChange={(link) => update({ link })} />
        <SymbolInput
          initial={symbol ?? ''}
          onResolve={(inst) =>
            params.link !== 'none' ? setLinked(params.link, inst) : update({ symbol: inst.symbol, streamer: inst.streamerSymbol, tick: inst.tickSize })
          }
        />
        <Seg value={FAVORITE_INTERVALS.includes(interval) ? interval : ('' as ChartInterval)} onChange={(p) => update({ period: p })} options={FAVORITE_INTERVALS.map((p) => ({ v: p, label: INTERVAL_LABEL[p] }))} />
        <select
          className={`iv-more${MORE_INTERVALS.includes(interval) ? ' on' : ''}`}
          title="More intervals"
          aria-label="More intervals"
          value={MORE_INTERVALS.includes(interval) ? interval : ''}
          onChange={(e) => e.target.value && update({ period: e.target.value })}
        >
          <option value="">⋯</option>
          {MORE_INTERVALS.map((i) => (
            <option key={i} value={i}>
              {INTERVAL_LABEL[i]}
            </option>
          ))}
        </select>
        <button className={`toggle${rth ? '' : ' on'}`} title="Extended hours (pre- and post-market bars)" aria-pressed={!rth} onClick={() => update({ rth: !rth })}>
          ETH
        </button>
        <span className="tb-sep" />
        <select className="series-type" title="Series type" aria-label="Series type" value={ui.seriesType} onChange={(e) => engine?.setSeriesType(e.target.value as SeriesType)}>
          {SERIES_TYPES.map((t) => (
            <option key={t} value={t}>
              {SERIES_LABEL[t]}
            </option>
          ))}
        </select>
        <div className="ind-anchor">
          <button className={`ind-btn${indMenu ? ' on' : ''}`} onClick={() => setIndMenu((o) => !o)} title="Indicators">
            <Icon name="indicators" />
            Indicators{ui.indicators.length ? <span className="count">{ui.indicators.length}</span> : null}
          </button>
          {indMenu && engine && <IndicatorMenu engine={engine} indicators={ui.indicators} edit={typeof indMenu === 'string' ? indMenu : undefined} onClose={() => setIndMenu(false)} />}
        </div>
        {compare ? (
          <span className="compare-chip" title={`Compared in percent with ${compare.symbol}`}>
            vs {compare.symbol}
            <button className="icon" aria-label="Remove compare" onClick={() => update({ compare: null })}>
              <Icon name="close" size={10} />
            </button>
          </span>
        ) : comparing ? (
          <div className="compare-input">
            <SymbolInput
              placeholder="Compare"
              autoFocus
              onResolve={(inst) => {
                setComparing(false)
                update({ compare: { symbol: inst.symbol, streamer: inst.streamerSymbol } })
              }}
            />
            <button className="icon" aria-label="Cancel compare" onClick={() => setComparing(false)}>
              <Icon name="close" size={10} />
            </button>
          </div>
        ) : (
          <button className="ghost" title="Compare with another symbol (percent scale)" onClick={() => setComparing(true)}>
            <Icon name="compare" />
          </button>
        )}
        <span className="tb-sep" />
        <div className="seg scale-seg">
          <button className={ui.mode === 'log' ? 'on' : ''} title="Logarithmic price scale" disabled={!!compare} onClick={() => engine?.setPriceScaleMode(ui.mode === 'log' ? 'normal' : 'log')}>
            Log
          </button>
          <button className={ui.mode === 'percent' ? 'on' : ''} title="Percent price scale" disabled={!!compare} onClick={() => engine?.setPriceScaleMode(ui.mode === 'percent' ? 'normal' : 'percent')}>
            %
          </button>
          <button className={ui.auto ? 'on' : ''} title="Auto-fit the price scale (double-click the axis also resets it)" onClick={() => engine?.setAutoScale(!ui.auto)}>
            Auto
          </button>
        </div>
      </Toolbar>
      <div className="chart-body">
        <DrawingRail
          tool={tool}
          onTool={pickTool}
          magnet={magnet}
          onMagnet={cycleMagnet}
          selected={!!selected}
          onDelete={() => {
            if (selected) engine?.removeDrawing(selected)
            focusChart() // the button is off now; Undo is about the chart
          }}
          onClear={() => {
            if (engine && confirm(`Remove all ${ui.drawings} drawing(s) on ${symbol}?`)) engine.clearDrawings()
            focusChart()
          }}
          drawingCount={ui.drawings}
        />
        <div className={`chart-host${staleBars ? ' stale' : ''}${streamer ? '' : ' no-symbol'}`} data-drawings={ui.drawings}>
          <div className="chart-canvas" ref={hostRef} onContextMenu={(e) => openChartMenu(e.nativeEvent, e.currentTarget, () => menuRef.current)} />
          {engine && on && !alertsLocked && <AlertAtPrice engine={engine} moves={crosshairMoved} busy={!!tool} onSet={setAlert} />}
          {!streamer && <Empty>Enter a symbol</Empty>}
          {streamer && loading && <div className="overlay-note">Loading history…</div>}
          {notice && <div className="chart-notice">{notice}</div>}
          {!latestInView && engine && (
            <button
              className="icon to-latest"
              style={{ width: engine.axisWidth }}
              title="Back to the latest bar (End)"
              aria-label="Back to the latest bar"
              onClick={() => {
                engine.scrollToLatest()
                focusChart()
              }}
            >
              <Icon name="latest" />
            </button>
          )}
          {editText && (
            <div className="chart-text-edit">
              <input
                autoFocus
                value={editText.text}
                placeholder="Note"
                onChange={(e) => setEditText({ ...editText, text: e.target.value })}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    setText()
                    closeText()
                  } else if (e.key === 'Escape') closeText()
                  e.stopPropagation()
                }}
                onBlur={() => {
                  setText()
                  setEditText(null)
                }}
              />
            </div>
          )}
        </div>
      </div>
      {ask && <WhichOrder orders={orders.filter((o) => ask.ids.includes(o.id))} onPick={(o) => start(o, ask.price)} onKeep={keep} />}
      {cancelling && <CancelDialog targets={cancelling} onClose={() => setCancelling(null)} />}
      {pending && engine && (
        <Confirm
          title="Change order price?"
          confirmLabel={`Change to ${reviewedChange ? fmtExact(frozenPrice(reviewedChange)) : engine.formatPrice(pending.price)}`}
          busy={!reviewedChange}
          sending={busy}
          offline={offline}
          onStop={stop}
          terms={reviewedChange ? intentTerms(reviewedChange) : ''}
          onConfirm={(terms) => void settle(terms)}
          onCancel={keep}
        >
          {/* once reviewed, only the review below: this app's copy of the order can be behind it */}
          {!reviewedChange && (
            <>
              <p className="confirm-order">
                {describeOpenOrder(pending.order)} · account {pending.order.accountNumber}
              </p>
              <p className="confirm-price">
                <span className="muted">{pending.from !== undefined ? engine.formatPrice(pending.from) : '—'}</span> → <b>{engine.formatPrice(pending.price)}</b>
              </p>
            </>
          )}
          {review?.for === pending && review.error ? (
              <p className="error-box">{review.error}</p>
            ) : reviewedChange ? (
              <div className="frozen-change" data-intent={reviewedChange.id}>
                <div>
                  <b>Sends {fmtExact(frozenPrice(reviewedChange))}</b> · account {reviewedChange.accountNumber} · {ENV_NAME[reviewedChange.env] ?? reviewedChange.env}
                </div>
                {reviewedChange.summary.map((l, i) => (
                  <div key={i} className="muted">
                    {l}
                  </div>
                ))}
                <div className="muted">
                  Reviewed by {reviewedChange.env === 'mock' ? 'the simulator' : 'tastytrade'}
                  {reviewedChange.dryRun?.buyingPowerChange !== undefined ? ` · BP effect ${fmtPrice(reviewedChange.dryRun.buyingPowerChange)}` : ''}
                </div>
                {reviewedChange.warnings.map((w, i) => (
                  <div key={`w${i}`} className="warn">
                    {w.message}
                  </div>
                ))}
              </div>
            ) : (
              <p className="muted">Reviewing the change…</p>
            )}
          {pendingLive && <p className="warn-box">Live account: this goes to the exchange.</p>}
        </Confirm>
      )}
    </div>
  )
}

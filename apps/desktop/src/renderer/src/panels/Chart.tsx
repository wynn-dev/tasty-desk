import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  CME_SESSION,
  DEFAULT_SYMBOL_STATE,
  isSymbolState,
  mergeSymbolState,
  darkTheme,
  newId,
  SERIES_TYPES,
  US_EQUITY_SESSION,
  type ChartEngine,
  type DrawingType,
  type IndicatorConfig,
  type MagnetMode,
  type OrderLine,
  type SeriesType,
  type SymbolChartState
} from '@tasty-desk/charts'
import { chartStateKey } from '@tasty-desk/core/symbols'
import { createDomChart, type DomChart } from '@tasty-desk/charts/dom'
import { endedOtherwise, type CancelItem, type CancelTarget } from '@shared/cancels'
import { candleKey } from '@shared/ipc'
import { intentTerms } from '@shared/terms'
import { isDone } from '@tasty-desk/core/orderStatus'
import { describeOpenOrder } from '@tasty-desk/core/orders'
import type { Order, OrderIntent, OrderType, TimeInForce } from '@shared/types'
import { tasty } from '../api'
import { CancelDialog } from '../components/CancelDialog'
import { Confirm } from '../components/Confirm'
import { getGridTheme } from '../components/canvasGrid'
import { Modal } from '../components/Modal'
import { cleanError, Empty, Icon, LinkPicker, Seg, SymbolInput, Toolbar } from '../components/common'
import { fmtExact, fmtPct, fmtPrice } from '../format'
import { cancelResultText, ENV_NAME, frozenPrice } from '../orders'
import { putIntent, setLinked, testHooks, useAccount, useLinked, useLock, useSettings, useStatus } from '../store/app'
import { cancelTrailingFlush, getQuote, release, retain, scheduleTrailingFlush, subscribeQuote } from '../store/quotes'
import { getUserState, onUserState, setUserState } from '../store/userState'
import { DrawingRail, IndicatorMenu } from './chart/ChartTools'
import {
  FAVORITE_INTERVALS,
  INTERVAL_LABEL,
  INTERVALS,
  lookbackFrom,
  MonthBuilder,
  normalizeInterval,
  orderLines,
  pickSymbolState,
  positionLines,
  serverPeriod,
  toEngineState,
  type ChartInterval
} from './chart/data'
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

const ChartQuoteHead = memo(function ChartQuoteHead({ streamer }: { streamer: string | undefined }) {
  const ref = useRef<HTMLCanvasElement>(null)
  useLayoutEffect(() => {
    const canvas = ref.current
    if (!canvas) return
    if (!streamer) {
      canvas.style.display = 'none'
      return
    }
    const ctx = canvas.getContext('2d', { alpha: false })
    if (!ctx) return
    const theme = getGridTheme()
    const dpr = window.devicePixelRatio || 1
    const cssW = 165
    const cssH = 18
    canvas.width = Math.round(cssW * dpr)
    canvas.height = Math.round(cssH * dpr)
    canvas.style.width = `${cssW}px`
    canvas.style.height = `${cssH}px`

    retain([streamer])
    let prevTxt = ''
    let prevColor = ''
    let shown = false
    const apply = (q: import('@shared/types').Quote | undefined) => {
      const last = q?.last
      if (last === undefined) {
        if (shown) {
          canvas.style.display = 'none'
          shown = false
        }
        return
      }
      const chg = q?.prevClose ? last - q.prevClose : undefined
      const color = chg === undefined || !Number.isFinite(chg) || chg === 0 ? theme.text : chg > 0 ? theme.up : theme.down
      const txt =
        chg !== undefined && q?.prevClose
          ? `${fmtPrice(last)} ${chg > 0 ? '+' : ''}${chg.toFixed(2)} (${fmtPct(chg / q.prevClose)})`
          : fmtPrice(last)
      if (shown && txt === prevTxt && color === prevColor) return
      prevTxt = txt
      prevColor = color
      if (!shown) {
        canvas.style.display = 'inline-block'
        shown = true
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      ctx.fillStyle = theme.panel
      ctx.fillRect(0, 0, cssW, cssH)
      ctx.font = theme.fontBold
      ctx.fillStyle = color
      ctx.textBaseline = 'middle'
      ctx.textAlign = 'right'
      ctx.fillText(txt, cssW, cssH / 2)
    }
    apply(getQuote(streamer))
    const off = subscribeQuote(streamer, apply)
    return () => {
      off()
      release([streamer])
    }
  }, [streamer])
  return <canvas ref={ref} className="quote-head" style={{ display: 'none', verticalAlign: 'middle' }} />
})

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
  const { positions, orders } = useAccount()
  const symbol = linked?.symbol ?? params.symbol
  const streamer = linked?.streamerSymbol ?? params.streamer
  const tick = linked?.tickSize ?? params.tick
  const interval = normalizeInterval(params.period)
  const rth = !!params.rth
  const compare = params.compare ?? null
  const magnet = params.magnet ?? 'off'

  const hostRef = useRef<HTMLDivElement>(null)
  const domRef = useRef<DomChart | null>(null)
  const [engine, setEngine] = useState<ChartEngine | null>(null)
  const [tool, setTool] = useState<DrawingType | null>(null)
  const [selected, setSelected] = useState<string | null>(null)
  const [ui, setUi] = useState({ indicators: [] as IndicatorConfig[], seriesType: 'candles' as SeriesType, mode: 'normal', auto: true, drawings: 0 })
  const [loading, setLoading] = useState(true)
  const [staleBars, setStaleBars] = useState(false)
  const [indMenu, setIndMenu] = useState(false)
  const [comparing, setComparing] = useState(false)
  const [pending, setPending] = useState<Pending | null>(null)
  /** several orders at one spot: which one to move to `price`, or to cancel */
  const [ask, setAsk] = useState<{ ids: string[]; price?: number } | null>(null)
  const [cancelling, setCancelling] = useState<CancelTarget[] | null>(null)
  /** server review of a dragged order line: the exact change Confirm will send */
  const [review, setReview] = useState<{ for: Pending; intent?: OrderIntent; error?: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null)
  const [editText, setEditText] = useState<{ id: string; text: string } | null>(null)

  const stateKey = useRef<string | null>(null)
  const applying = useRef(false)
  const lastSaved = useRef(DEFAULT_SYMBOL_STATE)
  const saveTimer = useRef<number | null>(null)
  const crosshair = useRef<{ time: number; price: number; pane: number } | null>(null)
  const ordersRef = useRef(orders)
  ordersRef.current = orders
  const linesRef = useRef<OrderLine[]>([])

  useEffect(() => setTitle(symbol ? `${symbol} · ${INTERVAL_LABEL[interval]}` : 'Chart'), [symbol, interval, setTitle])

  // ---------------------------------------------------------------- persistence (chart/<symbol>, shared via the server)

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
    const s = pickSymbolState(e.getState())
    if (JSON.stringify(s) === JSON.stringify(lastSaved.current)) return
    setUserState(key, s, lastSaved.current)
    lastSaved.current = s
  }, [])

  const apply = useCallback(
    (s: SymbolChartState) => {
      const e = domRef.current?.engine
      if (!e) return
      applying.current = true
      try {
        e.setState(toEngineState(s))
      } finally {
        applying.current = false
      }
      lastSaved.current = pickSymbolState(e.getState())
      refreshUi()
    },
    [refreshUi]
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

  // Engine callbacks read the latest closures through this ref.
  const handlers = useRef({
    stateChange: () => {},
    orderDrag: (_id: string, _price: number, _at: string[]) => {},
    orderCancel: (_ids: string[]) => {},
    editText: (_id: string) => {}
  })
  handlers.current = {
    stateChange: () => {
      refreshUi()
      if (applying.current || !stateKey.current) return
      if (saveTimer.current !== null) clearTimeout(saveTimer.current)
      saveTimer.current = window.setTimeout(saveNow, 250)
    },
    orderDrag: (_id, price, at) => pick(at, price),
    orderCancel: (ids) => pick(ids),
    editText: (id) => {
      const d = domRef.current?.engine.getDrawings().find((x) => x.id === id)
      if (d?.type === 'text') setEditText({ id, text: d.text ?? '' })
    }
  }

  // ---------------------------------------------------------------- engine lifetime

  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    const panelBg = getComputedStyle(document.documentElement).getPropertyValue('--panel').trim() || '#111111'
    const dom = createDomChart(host, {
      theme: { ...darkTheme, background: panelBg },
      interval,
      symbol: symbol ?? '',
      session: sessionFor(streamer),
      tickSize: tick ?? 0.01,
      magnet,
      onStateChange: () => handlers.current.stateChange(),
      onOrderDrag: (id, price, at) => handlers.current.orderDrag(id, price, at),
      onOrderCancel: (ids) => handlers.current.orderCancel(ids),
      onSelectionChange: (id) => setSelected(id),
      onToolDone: (type) => {
        setTool(null)
        if (type === 'text') {
          const id = dom.engine.selectedDrawing
          if (id) setEditText({ id, text: '' })
        }
      },
      onCrosshairMove: (info) => (crosshair.current = info ? { time: info.time, price: info.price, pane: info.pane } : null),
      onDrawingDoubleClick: (id) => handlers.current.editText(id)
    })
    domRef.current = dom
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

  // symbol, session, tick size
  useEffect(() => {
    if (!engine) return
    engine.setSymbol(symbol ?? '')
    engine.setSession(sessionFor(streamer))
    engine.setTickSize(tick ?? 0.01)
  }, [engine, symbol, streamer, tick])

  // indicators, drawings and series type follow the symbol (and the owner's other devices)
  useEffect(() => {
    if (!engine || !symbol) return
    saveNow()
    const key = chartStateKey(symbol)
    stateKey.current = key
    const v = getUserState(key)
    apply(isSymbolState(v) ? v : DEFAULT_SYMBOL_STATE)
    const off = onUserState(key, (next) => {
      if (next !== undefined && !isSymbolState(next)) return
      const remote = next ?? DEFAULT_SYMBOL_STATE
      // An update can arrive during the 250 ms before our edit is saved.
      const mine = pickSymbolState(engine.getState())
      const merged = mergeSymbolState(lastSaved.current, mine, remote)
      apply(merged)
      if (JSON.stringify(merged) !== JSON.stringify(remote)) setUserState(key, merged, remote)
    })
    return () => {
      off()
      saveNow()
      stateKey.current = null
    }
  }, [engine, symbol, apply, saveNow])

  // bars
  useEffect(() => {
    if (!engine || !streamer) return
    engine.setInterval(interval)
    const period = serverPeriod(interval)
    const key = candleKey(streamer, period, rth)
    const months = interval === '1M' ? new MonthBuilder() : null
    setLoading(true)
    let last = 0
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
        const bars = months ? months.set(u.candles) : u.candles
        engine.setBars(bars)
        last = bars.at(-1)?.time ?? 0
        setLoading(false)
        setStaleBars(!!u.stale)
        return
      }
      let added = false
      for (const b of months ? months.update(u.candles) : u.candles) {
        if (b.time < last) continue
        pendingBars.set(b.time, b)
        last = b.time
        added = true
      }
      if (added) scheduleTrailingFlush(flushBars)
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
  // TODO(alerts): the server has no price alerts yet. When it does, map them to
  // engine.setAlerts() here and handle onAlertDrag like order drags.

  useEffect(() => {
    if (!notice) return
    const t = setTimeout(() => setNotice(null), notice.ok ? 3500 : 8000)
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

  const cancelled = ([{ intent: r, error }]: CancelItem[]) =>
    setNotice(
      !r
        ? { ok: false, text: error ?? 'The cancel was not sent' }
        : endedOtherwise(r)
          ? { ok: false, text: `Cancel: ${cancelResultText(r)}` }
          : r.outcome === 'accepted' || r.outcome === 'pending'
            ? { ok: true, text: 'Cancel requested' }
            : { ok: false, text: r.outcome === 'unknown' ? 'Cancel outcome unknown: see Orders' : (r.error ?? `Cancel ${r.outcome}`) }
    )

  const settle = async (terms: string) => {
    const p = pending
    if (!p || !engine || busy) return
    setBusy(true)
    try {
      const it = review?.for === p ? review.intent : undefined
      if (!it) return
      const r = await tasty.submitIntent({ intentId: it.id, accountNumber: it.accountNumber }, terms)
      putIntent(r)
      if (r.outcome === 'accepted' || r.outcome === 'pending') setNotice({ ok: true, text: `Order change sent: ${engine.formatPrice(p.price)}` })
      else {
        setNotice({ ok: false, text: r.error ?? `The change was ${r.outcome}` })
        engine.setOrders(linesRef.current)
      }
    } catch (e) {
      setNotice({ ok: false, text: cleanError(e) })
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
    setNotice({ ok: false, text: 'The order changed (or the chart moved) before you confirmed: nothing was sent.' })
  }, [pending, orders, symbol, engine, busy])

  const keep = () => {
    // Put a dragged line back where the order really is.
    engine?.setOrders(linesRef.current)
    setPending(null)
    setAsk(null)
  }

  // ---------------------------------------------------------------- toolbar actions

  const pickTool = (t: DrawingType | null) => {
    engine?.setDrawingTool(t)
    setTool(t)
    domRef.current?.element.focus({ preventScroll: true })
  }
  const cycleMagnet = () => {
    const next: MagnetMode = magnet === 'off' ? 'weak' : magnet === 'weak' ? 'strong' : 'off'
    engine?.setMagnet(next)
    update({ magnet: next })
  }
  const live = status?.env === 'production'
  // The confirmation is about the reviewed intent: its own price, account and environment (H13).
  const reviewedChange = pending && review?.for === pending ? review.intent : undefined
  const pendingLive = reviewedChange ? reviewedChange.env === 'production' : live

  return (
    <div className="panel chart-panel">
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
          {indMenu && engine && <IndicatorMenu engine={engine} indicators={ui.indicators} onClose={() => setIndMenu(false)} />}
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
        <span className="spacer" />
        <ChartQuoteHead streamer={streamer} />
      </Toolbar>
      <div className="chart-body">
        <DrawingRail
          tool={tool}
          onTool={pickTool}
          magnet={magnet}
          onMagnet={cycleMagnet}
          selected={!!selected}
          onDelete={() => selected && engine?.removeDrawing(selected)}
          onClear={() => {
            if (engine && confirm(`Remove all ${ui.drawings} drawing(s) on ${symbol}?`)) engine.setDrawings([])
            // setDrawings is silent in the engine; persist it.
            handlers.current.stateChange()
          }}
          drawingCount={ui.drawings}
        />
        <div className={`chart-host${staleBars ? ' stale' : ''}${streamer ? '' : ' no-symbol'}`} data-drawings={ui.drawings}>
          <div className="chart-canvas" ref={hostRef} />
          {!streamer && <Empty>Enter a symbol</Empty>}
          {streamer && loading && <div className="overlay-note">Loading history…</div>}
          {notice && <div className={`chart-notice ${notice.ok ? 'ok' : 'bad'}`}>{notice.text}</div>}
          {editText && (
            <div className="chart-text-edit">
              <input
                autoFocus
                value={editText.text}
                placeholder="Note"
                onChange={(e) => setEditText({ ...editText, text: e.target.value })}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    engine?.updateDrawing(editText.id, { text: editText.text || 'Note' })
                    setEditText(null)
                  } else if (e.key === 'Escape') setEditText(null)
                  e.stopPropagation()
                }}
                onBlur={() => {
                  engine?.updateDrawing(editText.id, { text: editText.text || 'Note' })
                  setEditText(null)
                }}
              />
            </div>
          )}
        </div>
      </div>
      {ask && <WhichOrder orders={orders.filter((o) => ask.ids.includes(o.id) && !isDone(o))} onPick={(o) => start(o, ask.price)} onKeep={keep} />}
      {cancelling && <CancelDialog targets={cancelling} onDone={cancelled} onClose={() => setCancelling(null)} />}
      {pending && engine && (
        <Confirm
          title="Change order price?"
          confirmLabel={`Change to ${reviewedChange ? fmtExact(frozenPrice(reviewedChange)) : engine.formatPrice(pending.price)}`}
          busy={!reviewedChange}
          sending={busy}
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

import { createDomChart } from '../src/dom/index.ts'
import {
  type Bar,
  type ChartState,
  darkTheme,
  type Drawing,
  type DrawingType,
  intervalSeconds,
  LAYER_ALL,
  LAYER_OVERLAY,
  lightTheme,
  listIndicators,
  type OrderLine,
  SERIES_TYPES,
  type SeriesType,
  US_EQUITY_SESSION
} from '../src/index.ts'
import { aggregate, makeMarket, tick } from './data.ts'

const params = new URLSearchParams(location.search)
const scene = params.get('scene')
const STORE_KEY = 'tdc-demo-state'

// ---------------------------------------------------------------------------
// Data

const market = makeMarket(6000, Date.now() / 1000)
let interval = '5m'
const INTERVALS = ['1m', '5m', '15m', '1h', '4h', '1d', '1w']

function barsFor(iv: string, src: 'base' | 'compare' = 'base'): Bar[] {
  const sec = intervalSeconds(iv)
  if (sec >= 86400) {
    const daily = market.daily.map((b) => ({ ...b }))
    const lastDay = aggregate(market[src], 86400)
    const merged = [...daily.filter((b) => b.time < lastDay[0]!.time), ...lastDay]
    return sec > 86400 ? aggregate(merged, 604800).map((b) => ({ ...b, time: b.time - 3 * 86400 })) : merged
  }
  return aggregate(market[src], sec)
}

// ---------------------------------------------------------------------------
// Chart

const host = document.getElementById('chart')!
let lastEvent = ''
const dom = createDomChart(host, {
  interval,
  symbol: 'SPY',
  session: US_EQUITY_SESSION,
  tickSize: 0.01,
  onOrderDrag(id, price) {
    lastEvent = `replace ${id} → ${price.toFixed(2)} (app callback; the engine never sends orders)`
    setTimeout(() => {
      orders = orders.map((o) => (o.id === id ? { ...o, price } : o))
      chart.setOrders(orders)
    }, 120)
  },
  onOrderCancel(ids) {
    lastEvent = `cancel ${ids[0]} (app callback)`
    orders = orders.filter((o) => o.id !== ids[0])
    chart.setOrders(orders)
  },
  onAlertDrag(id, price) {
    lastEvent = `alert ${id} → ${price.toFixed(2)}`
    alerts = alerts.map((a) => (a.id === id ? { ...a, price } : a))
    chart.setAlerts(alerts)
  },
  onToolDone() {
    renderTools()
  },
  onStateChange() {
    if (!scene) {
      try {
        localStorage.setItem(STORE_KEY, JSON.stringify(chart.getState()))
      } catch {
        /* private mode */
      }
    }
    renderToolbar()
  },
  onDrawingDoubleClick(id) {
    const d = chart.getDrawings().find((x) => x.id === id)
    if (d?.type === 'text') {
      const text = prompt('Text', d.text ?? '')
      if (text !== null) chart.updateDrawing(id, { text })
    }
  }
})
const chart = dom.engine
chart.setBars(barsFor(interval))

// paint timing for the status bar
let paintMs = 0
let paints = 0
const origPaint = chart.paint.bind(chart)
chart.paint = (layer, p) => {
  const t = performance.now()
  origPaint(layer, p)
  paintMs = paintMs * 0.9 + (performance.now() - t) * 0.1
  paints++
}

let orders: OrderLine[] = []
let alerts: { id: string; price: number; label?: string }[] = []
let tradingOn = false
let compareOn = false
let dark = true

function setTrading(on: boolean): void {
  tradingOn = on
  const last = chart.series.close[chart.series.length - 1]!
  const avg = Math.round((last - 1.85) * 100) / 100
  chart.setPositions(on ? [{ id: 'pos', price: avg, quantity: 300, multiplier: 1 }] : [])
  orders = on
    ? [
        { id: 'o1', price: Math.round((last + 2.4) * 100) / 100, quantity: 100, side: 'sell', label: 'LMT' },
        { id: 'o2', price: Math.round((last - 3.1) * 100) / 100, quantity: 300, side: 'sell', label: 'STP' }
      ]
    : []
  alerts = on ? [{ id: 'a1', price: Math.round((last + 4.2) * 100) / 100 }] : []
  chart.setOrders(orders)
  chart.setAlerts(alerts)
}

function setInterval_(iv: string): void {
  interval = iv
  chart.setInterval(iv)
  chart.setBars(barsFor(iv))
  if (compareOn) chart.setCompare(barsFor(iv, 'compare'), { symbol: 'QQQ' })
  renderToolbar()
}

// ---------------------------------------------------------------------------
// Toolbar

const toolbar = document.getElementById('toolbar')!
const tools = document.getElementById('tools')!
const status = document.getElementById('status')!

function button(label: string, on: boolean, onClick: () => void, title?: string): HTMLButtonElement {
  const b = document.createElement('button')
  b.textContent = label
  if (on) b.className = 'on'
  if (title) b.title = title
  b.onclick = onClick
  return b
}
const sep = () => Object.assign(document.createElement('span'), { className: 'sep' })

const SERIES_LABEL: Record<SeriesType, string> = {
  candles: 'Candles',
  hollow: 'Hollow candles',
  'heikin-ashi': 'Heikin Ashi',
  bars: 'OHLC bars',
  line: 'Line',
  area: 'Area',
  baseline: 'Baseline'
}

function renderToolbar(): void {
  toolbar.replaceChildren()
  toolbar.append(Object.assign(document.createElement('span'), { className: 'sym', textContent: 'SPY' }))
  for (const iv of INTERVALS) toolbar.append(button(iv === '1d' ? 'D' : iv === '1w' ? 'W' : iv, iv === interval, () => setInterval_(iv)))
  toolbar.append(sep())
  const st = document.createElement('select')
  for (const t of SERIES_TYPES) st.append(new Option(SERIES_LABEL[t], t, false, t === chart.seriesType))
  st.onchange = () => chart.setSeriesType(st.value as SeriesType)
  toolbar.append(st)
  const ind = document.createElement('select')
  ind.append(new Option('Indicators…', ''))
  for (const d of listIndicators()) ind.append(new Option(d.name, d.type))
  ind.onchange = () => {
    if (ind.value) chart.addIndicator(ind.value)
    ind.value = ''
  }
  toolbar.append(ind)
  if (chart.getIndicators().length) toolbar.append(button('Clear', false, () => chart.getIndicators().forEach((i) => chart.removeIndicator(i.id)), 'Remove all indicators'))
  toolbar.append(sep())
  const mode = chart.mainScale.mode
  toolbar.append(button('Auto', chart.mainScale.autoScale, () => chart.setAutoScale(!chart.mainScale.autoScale)))
  toolbar.append(button('Log', mode === 'log', () => chart.setPriceScaleMode(mode === 'log' ? 'normal' : 'log')))
  toolbar.append(button('%', mode === 'percent', () => chart.setPriceScaleMode(mode === 'percent' ? 'normal' : 'percent')))
  toolbar.append(sep())
  toolbar.append(button('Vol', chart.showVolume, () => chart.setShowVolume(!chart.showVolume)))
  toolbar.append(button('ETH', chart.sessionShading, () => chart.setSessionShading(!chart.sessionShading), 'Shade extended hours'))
  toolbar.append(button(`Magnet ${chart.magnet}`, chart.magnet !== 'off', () => chart.setMagnet(chart.magnet === 'off' ? 'weak' : chart.magnet === 'weak' ? 'strong' : 'off')))
  toolbar.append(
    button('vs QQQ', compareOn, () => {
      compareOn = !compareOn
      chart.setCompare(compareOn ? barsFor(interval, 'compare') : null, { symbol: 'QQQ' })
      renderToolbar()
    })
  )
  toolbar.append(
    button('Orders', tradingOn, () => {
      setTrading(!tradingOn)
      renderToolbar()
    }, 'Show a position, working orders and an alert')
  )
  toolbar.append(sep())
  toolbar.append(button('5k bars', false, () => chart.showLast(5000), 'Zoom out to 5,000 bars'))
  toolbar.append(button('Latest', chart.timeScale.followLatest, () => chart.scrollToLatest()))
  toolbar.append(
    button(dark ? 'Light' : 'Dark', false, () => {
      dark = !dark
      chart.setTheme(dark ? darkTheme : lightTheme)
      document.body.style.background = dark ? '#0a0a0a' : '#ffffff'
      renderToolbar()
    })
  )
}

const TOOLS: [DrawingType | null, string, string][] = [
  [null, '⌖', 'Pointer'],
  ['trend', '╱', 'Trend line'],
  ['ray', '↗', 'Ray'],
  ['extended', '⟷', 'Extended line'],
  ['hline', '―', 'Horizontal line'],
  ['hray', '⊢', 'Horizontal ray'],
  ['vline', '│', 'Vertical line'],
  ['channel', '▱', 'Parallel channel'],
  ['rect', '▭', 'Rectangle'],
  ['fib-retracement', 'Fib', 'Fib retracement'],
  ['fib-extension', 'FbX', 'Trend-based fib extension'],
  ['price-range', '↕', 'Price range'],
  ['date-range', '↔', 'Date range'],
  ['measure', '⊿', 'Measure'],
  ['long', 'L', 'Long position'],
  ['short', 'S', 'Short position'],
  ['text', 'T', 'Text / note'],
  ['arrow', '→', 'Arrow']
]

function renderTools(): void {
  tools.replaceChildren()
  for (const [type, label, title] of TOOLS) {
    tools.append(
      button(label, chart.drawingTool === type, () => {
        chart.setDrawingTool(type)
        renderTools()
      }, title)
    )
  }
  tools.append(button('⌫', false, () => chart.selectedDrawing && chart.removeDrawing(chart.selectedDrawing), 'Delete selected (Del)'))
  tools.append(button('✕', false, () => chart.setDrawings([]), 'Remove all drawings'))
}

setInterval(() => {
  status.innerHTML =
    `<span>bars <b>${chart.series.length}</b></span>` +
    `<span>visible <b>${Math.round(chart.timeScale.visibleBars)}</b></span>` +
    `<span>paint <b>${paintMs.toFixed(2)} ms</b> avg/layer</span>` +
    `<span>layers painted <b>${paints}</b></span>` +
    `<span>drawings <b>${chart.getDrawings().length}</b></span>` +
    (lastEvent ? `<span>${lastEvent}</span>` : '')
}, 250)

// ---------------------------------------------------------------------------
// Streaming

let streaming = !scene
setInterval(() => {
  if (!streaming) return
  const now = Date.now() / 1000
  const { base, compare } = tick(market, now)
  const sec = intervalSeconds(interval)
  const t = sec >= 86400 ? chart.series.time[chart.series.length - 1]! : Math.floor(base.time / sec) * sec
  const lastT = chart.series.time[chart.series.length - 1]!
  const cur = t === lastT ? chart.series.bar(chart.series.length - 1) : { time: t, open: base.open, high: base.high, low: base.low, close: base.close, volume: 0 }
  chart.updateBar({
    time: t,
    open: cur.open,
    high: Math.max(cur.high, base.close),
    low: Math.min(cur.low, base.close),
    close: base.close,
    volume: (cur.volume ?? 0) + 120
  })
  if (compareOn) chart.updateCompareBar({ ...compare, time: t })
}, 200)

// ---------------------------------------------------------------------------
// Scenes for screenshots, and the in-browser benchmark

function pt(fromEnd: number, price: number) {
  const s = chart.series
  return { time: s.time[s.length - 1 - fromEnd]!, price }
}
function closeAt(fromEnd: number): number {
  const s = chart.series
  return s.close[s.length - 1 - fromEnd]!
}
function lowIn(a: number, b: number): number {
  let v = Infinity
  for (let k = a; k <= b; k++) v = Math.min(v, chart.series.low[chart.series.length - 1 - k]!)
  return v
}
function highIn(a: number, b: number): number {
  let v = -Infinity
  for (let k = a; k <= b; k++) v = Math.max(v, chart.series.high[chart.series.length - 1 - k]!)
  return v
}

function applyScene(name: string): void {
  streaming = false
  chart.setDrawings([])
  chart.getIndicators().forEach((i) => chart.removeIndicator(i.id))
  chart.setCompare(null)
  compareOn = false
  if (name === 'overview') {
    setInterval_('5m')
    chart.setSeriesType('candles')
    chart.addIndicator('ema', { length: 21 })
    chart.addIndicator('vwap', { bands: 1 })
    chart.addIndicator('bb')
    chart.addIndicator('rsi')
    chart.addIndicator('macd')
    chart.showLast(150)
    const hi = highIn(40, 110), lo = lowIn(40, 110)
    const drawings: Drawing[] = [
      { id: 'tl', type: 'trend', points: [pt(130, lowIn(120, 140)), pt(60, lowIn(55, 65))], style: { color: '#d8d8d8', width: 1.5 } },
      { id: 'fib', type: 'fib-retracement', points: [pt(110, lo), pt(45, hi)] },
      { id: 'zone', type: 'rect', points: [pt(140, closeAt(140) + 0.6), pt(118, closeAt(140) - 0.4)], style: { color: '#e0a336', fill: 'rgba(224,163,54,0.07)' } },
      { id: 'pos', type: 'long', quantity: 200, points: [pt(30, closeAt(30)), pt(4, closeAt(30) + 2.4), pt(4, closeAt(30) - 1.1)] },
      { id: 'note', type: 'text', text: 'Opening range break', style: { box: true, color: '#e0a336' }, points: [pt(100, highIn(95, 105) + 0.9)] }
    ]
    chart.setDrawings(drawings)
    setTrading(true)
    chart.handleGesture({ type: 'pointer-move', x: host.clientWidth * 0.62, y: host.clientHeight * 0.3, pointer: 'mouse', time: 0 })
  } else if (name === 'trend') {
    setInterval_('15m')
    chart.setSeriesType('heikin-ashi')
    chart.addIndicator('ichimoku')
    chart.addIndicator('supertrend')
    chart.addIndicator('vprofile')
    chart.addIndicator('adx')
    chart.showLast(220)
    setTrading(false)
    const a = lowIn(150, 200), b = highIn(90, 140), c = lowIn(50, 90)
    chart.setDrawings([
      { id: 'ch', type: 'channel', points: [pt(200, lowIn(195, 205)), pt(60, lowIn(55, 65)), pt(150, highIn(140, 160))], style: { color: '#c47a4a' } },
      { id: 'fx', type: 'fib-extension', points: [pt(180, a), pt(115, b), pt(70, c)] },
      { id: 'm', type: 'measure', points: [pt(40, closeAt(40)), pt(8, closeAt(8))] }
    ])
    chart.handleGesture({ type: 'pointer-leave' })
  } else if (name === 'compare') {
    setInterval_('1h')
    chart.setSeriesType('area')
    compareOn = true
    chart.setCompare(barsFor('1h', 'compare'), { symbol: 'QQQ', color: '#e0a336' })
    chart.addIndicator('stoch')
    chart.addIndicator('obv')
    chart.showLast(90)
    setTrading(false)
    chart.setDrawings([{ id: 'dr', type: 'date-range', points: [pt(70, highIn(0, 89)), pt(30, lowIn(0, 89))] }])
    chart.handleGesture({ type: 'pointer-leave' })
  } else if (name === 'mobile') {
    document.body.classList.add('compact')
    setInterval_('1m')
    chart.setSeriesType('candles')
    chart.addIndicator('vwap')
    chart.addIndicator('ema', { length: 9 })
    chart.showLast(70)
    setTrading(true)
    chart.handleGesture({ type: 'pointer-leave' })
  }
  renderToolbar()
  renderTools()
  dom.flush()
}

/** Full repaint and overlay-only timings at `bars` visible bars. */
function bench(bars = 5000, frames = 120): Record<string, number> {
  streaming = false
  setInterval_('1m')
  chart.showLast(bars)
  const stats = (xs: number[]) => {
    xs.sort((a, b) => a - b)
    return { median: xs[Math.floor(xs.length / 2)]!, p95: xs[Math.floor(xs.length * 0.95)]! }
  }
  const run = (mask: number) => {
    const xs: number[] = []
    for (let k = 0; k < frames; k++) {
      chart.handleGesture({ type: 'pointer-move', x: 100 + (k % 50) * 10, y: 200, pointer: 'mouse', time: k })
      chart.invalidate(mask)
      const t = performance.now()
      dom.flush()
      xs.push(performance.now() - t)
    }
    return stats(xs)
  }
  const full = run(LAYER_ALL)
  const overlay = run(LAYER_OVERLAY)
  chart.addIndicator('ema', { length: 21 })
  chart.addIndicator('bb')
  chart.addIndicator('rsi')
  chart.addIndicator('macd')
  const fullInd = run(LAYER_ALL)
  return {
    visibleBars: Math.round(chart.timeScale.visibleBars),
    fullMedian: full.median,
    fullP95: full.p95,
    overlayMedian: overlay.median,
    overlayP95: overlay.p95,
    fullWith4IndicatorsMedian: fullInd.median,
    fullWith4IndicatorsP95: fullInd.p95
  }
}

declare global {
  interface Window {
    __demo: { chart: typeof chart; applyScene: typeof applyScene; bench: typeof bench; ready: boolean }
  }
}
window.__demo = { chart, applyScene, bench, ready: false }

if (scene) applyScene(scene)
else {
  try {
    const saved = localStorage.getItem(STORE_KEY)
    if (saved) {
      const s = JSON.parse(saved) as ChartState
      if (s.interval && s.interval !== interval) setInterval_(s.interval)
      chart.setState(s)
    } else {
      chart.addIndicator('ema', { length: 21 })
      chart.addIndicator('vwap')
      chart.addIndicator('rsi')
      chart.showLast(160)
    }
  } catch {
    chart.showLast(160)
  }
  renderToolbar()
  renderTools()
}
window.__demo.ready = true

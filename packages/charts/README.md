# @tasty-desk/charts

The Tasty Desk charting engine. It is a pure TypeScript core with no runtime dependencies, and it renders through a small `Painter` interface. There are two adapters:

- **Canvas 2D**, for the desktop app (Electron) and the web.
- **Skia**, for the iOS app, through One's `UI.Canvas` / `UI.Drawing`.

The same engine, state JSON and drawings run on both.

![Candles with EMA, VWAP bands, Bollinger Bands, RSI, MACD, drawings and order lines](docs/overview.png)

| | |
|---|---|
| ![Heikin Ashi, Ichimoku, Supertrend, volume profile, channel, fib extension](docs/trend.png) | ![Compare against QQQ in percent mode, Stochastic and OBV](docs/compare.png) |

<img src="docs/mobile.png" width="260" alt="Phone-size chart with VWAP, order and position lines and countdown">

## Contents

```
src/
  core/        series (typed-array OHLCV), time zones & sessions, price/time scales, kinetic scroll
  indicators/  registry, incremental math, 18 built-ins
  drawings/    JSON model, geometry, hit testing, handles, rendering for 17 tools
  chart/       ChartEngine (layout, panes, layers, input, overlays, state), series renderers
  render/      Painter contract, theme, RecordingPainter (render list), NullPainter
  input/       abstract gesture events
  adapters/
    canvas/    CanvasPainter (CanvasRenderingContext2D, DPR aware)
    skia/      SkiaPainter, SkiaChartSurface (per-layer Picture cache), One gesture plan
  dom/         createDomChart: stacked canvases + DOM input + rAF loop
demo/          Vite page with synthetic streaming data and a full toolbar
scripts/       bench.ts (engine micro-benchmark), screenshots.mjs (Playwright)
docs/          screenshots and browser benchmark output
```

Entry points: `@tasty-desk/charts` (the engine, with no DOM use at runtime), `@tasty-desk/charts/dom` (browser host) and `@tasty-desk/charts/skia` (One/Skia host). The sources use only erasable TypeScript (`erasableSyntaxOnly`), so Vite, Bun, One and `node --experimental-strip-types` can load them as they are, with no build step.

## Develop

```bash
cd packages/charts
pnpm install       # links the whole workspace
pnpm test          # vitest
pnpm typecheck
pnpm demo          # http://localhost:5199
pnpm bench         # engine micro-benchmark (Node)
pnpm screenshots   # builds the demo, writes docs/*.png and docs/bench-browser.json
```

`pnpm screenshots` uses Playwright's Chromium. If the headless shell for Playwright 1.65.2 is not installed, either run `pnpm exec playwright install chromium-headless-shell`, or point `PW_CHROMIUM` at an existing Chromium binary. The checked-in screenshots were made that way, with the cached headless shell build 1259.

## Quick start (browser / Electron renderer)

```ts
import { createDomChart } from '@tasty-desk/charts/dom'
import { US_EQUITY_SESSION } from '@tasty-desk/charts'

const { engine, destroy } = createDomChart(hostDiv, {
  symbol: 'SPY',
  interval: '5m',
  session: US_EQUITY_SESSION,           // axis time zone (bars under a day), ETH shading, VWAP anchor
  tickSize: 0.01,
  // app decides; engine never sends orders. Several orders drawn at one spot all come, topmost first: ask which
  onOrderDrag: (id, price, at) => at.length > 1 ? app.askWhich(at, price) : app.replaceOrderPrice(id, price),
  onOrderCancel: (ids) => ids.length > 1 ? app.askWhich(ids) : app.reviewCancel(ids[0]),
  onDrawingsChange: (drawings) => store.saveDrawings(symbol, drawings),
  onStateChange: () => store.saveChartState(engine.getState())
})

engine.setBars(history)                 // [{ time (UTC s), open, high, low, close, volume }]
engine.updateBar(bar)                   // streaming: same time = update, later = append, earlier = merge
engine.addIndicator('rsi', { length: 14 })
engine.setPositions([{ id: 'p', price: 412.1, quantity: 100 }])
engine.setOrders([{ id: 'o1', price: 415, quantity: 100, side: 'sell', label: 'LMT' }])
engine.setPriceSnap((price) => nearestValid(price))   // when the tick changes with the price; else drags snap to tickSize
engine.setDrawingTool('fib-retracement')
```

## Engine API (summary)

| Area | Calls |
|---|---|
| Data | `setBars`, `updateBar`, `setInterval(iv)`, `setSession`, `setSymbol`, `setCompare(bars \| null, {symbol, color})`, `updateCompareBar` |
| Look | `setSeriesType('candles' \| 'hollow' \| 'heikin-ashi' \| 'bars' \| 'line' \| 'area' \| 'baseline')`, `setTheme`, `setShowVolume`, `setSessionShading`, `setMagnet('off' \| 'weak' \| 'strong')` |
| Scales | `setPriceScaleMode('normal' \| 'log' \| 'percent')`, `setAutoScale`, `showLast(n)`, `scrollToLatest()`, `timeScale`, `panes[k].scale` |
| Indicators | `addIndicator(type, params?, {style, hidden})`, `updateIndicator`, `setIndicatorHidden`, `removeIndicator`, `getIndicators`, `getIndicatorValues(id)` |
| Drawings | `setDrawingTool(type \| null, sticky?)`, `getDrawings`/`setDrawings`/`addDrawing`/`updateDrawing`/`removeDrawing`/`clearDrawings`, `undo()`, `redo()`, `select` |
| Keyboard | `handleKey('Delete' \| 'Escape' \| 'ArrowLeft' \| 'ArrowRight' \| 'ArrowUp' \| 'ArrowDown' \| 'End')`; callback `onLatestInView` |
| Shared crosshair | `setSharedCrosshair({time, daily, price?} \| null)` shows another chart's; callback `onCrosshairMove` |
| Trading | `setPositions`, `setOrders`, `setAlerts`; callbacks `onOrderDrag`, `onOrderDragPreview`, `onOrderCancel`, `onAlertDrag` |
| State | `getState(): ChartState` and `setState(state)`. These are plain JSON: series type, interval, scales, indicators with params and styles, pane heights, drawings |
| Host loop | `resize(w, h)`, `handleGesture(e)`, `frame(now) → dirtyMask`, `paint(layer, painter)`, `render({background, main, overlay})`, `animating`, `cursor`, `on(callbacks)` |
| Hit testing | `hitTest(x, y)` returns an order, order-cancel, alert, drawing+handle, separator, price-axis, time-axis or pane |

### Floating controls

Pass `volumeOverlay: true` to `ChartEngine` for faint volume behind the price series. `showVolume` still turns it on and off.
Pass `insets: { top, right, bottom, left }` for controls covering the chart, in points or CSS pixels.
Call `engine.setInsets({ top, bottom })` when they move. Omitted sides are zero and `setInsets({})` clears them.
Keep the canvas at full size and pass gestures in its coordinates. The host should keep drawing while
`engine.animating` is true during the 200 ms transition. Neither option is saved in chart state.

[466 × 678 pt](docs/overlay-466.png) and [402 × 874 pt](docs/overlay-402.png) in both themes, with the space for the host controls left open.

### Phone look

`look: 'phone'` is for a small screen held in the hand; without it nothing below draws. The legend wraps and folds to two
rows, a line carries a rounded tag with words, one whose price is out of view keeps a tag at the edge, and study panes
share the bottom of the plot, two at a time.

| Calls | |
|---|---|
| `PositionLine.words`, `OrderLine.words/name/tone/draft`, `AlertLine.reached` | what the tags say and how they look |
| `onTap(tap)`, `selectLine(id)`, `onLineSelect(id)` | a tag, line or legend name was tapped; the line in hand has a handle, and only it can be dragged |
| `onHold({x, y, price, time})`, `endHold()` | a finger held the bars and was lifted: the crosshair stays at a price an order can have until it is tapped away |
| `onMeasure({change, percent, seconds, bars})` | two fingers held still for 0.25 s measure from close to close until one is lifted (`measure` gestures) |
| `onOrderDragPreview`, `onAlertDragPreview`, `onSnap()` | the price under the finger; a point being drawn caught a bar's high or low |
| `setWaiting(ids)`, `canUndo` | a small clock beside drawings not saved yet; `undo()` takes back one point of a half-placed drawing at a time |
| `setTitled`, `setLegendTag`, `setTagScale(1..1.3)`, `setMotion(on)`, `showLines(on)` | symbol and interval in the legend, its outlined tag, larger tags, no movement, lines away |
| `followRows({prices, rowHeight, offset})`, `onRowsDrag(dy)`, `onRowsDragEnd(velocity)` | heights follow a table's rows (an option chain's strikes): no price axis or study panes, and a vertical drag is the table's |
| `setZones([{from?, to?, color}])`, `setLevels([{price, text, color, dash?}])` | bands and marks behind the bars |

### Layers and the frame loop

The engine paints three layers. Each layer is invalidated separately, and the host repaints only the ones that are dirty:

| Layer | Contents | Repainted when |
|---|---|---|
| `LAYER_BACKGROUND` | background, ETH shading, grid, axis labels | viewport or scale range changes |
| `LAYER_MAIN` | volume, series, indicators, drawings, position/order/alert lines | data tick, edits |
| `LAYER_OVERLAY` | crosshair and its labels, legends, the price tags of the last trade (with the bar-close countdown), positions, orders and alerts, laid out so none covers another, and whatever drawing or order line is being dragged | every pointer move, once a second |

The engine calls `onRequestRender` when anything becomes dirty, and the host schedules one frame. During a drag, the item being dragged is drawn on the overlay, so the candles are not repainted while you move a drawing or an order line.

### Input

Hosts translate platform input into `GestureEvent`s: `pointer-down/move/up/leave`, `wheel` (`pinch: true` for a trackpad pinch), `pinch` (cumulative scale and focal point), `long-press` and `double-tap`.

| Input | Effect |
|---|---|
| Drag on a pane | Pans, with kinetic coasting on release. If auto-scale is off, a vertical drag also pans the price. |
| Wheel or trackpad pinch | Zooms, anchored at the cursor. |
| Horizontal trackpad swipe | Scrolls. |
| Wheel on the price axis | Scales vertically, about the cursor. |
| Drag on the price axis | As TradingView: up stretches the prices, down squeezes them, about the middle of the pane. |
| Drag on the time axis | Zooms. |
| Double-tap on an axis | Resets that axis. |
| Drag a pane separator | Resizes the panes. |
| Drag an order or alert line | Moves it to a valid price, for the app to confirm. A finger can start within 22 pt of the line and move up or down; sideways still pans. A mouse has to be on the line. |
| Long-press (touch) | Shows a crosshair that follows the finger. A tap hides it. |
| Drawing tools | Create a drawing by drag, or by clicking each point in turn. Points snap to bars, and to OHLC when the magnet is on. |
| A selected drawing | Shows handles: drag a handle to reshape it, or the body to move it. |

### Indicators

Built-in: `sma`, `ema`, `wma`, `vwap` (session anchored, optional σ bands), `bb`, `keltner`, `donchian`, `rsi`, `macd`, `stoch`, `atr`, `adx` (ADX/+DI/−DI), `obv`, `cci`, `ichimoku`, `supertrend`, `psar` and `vprofile` (volume profile of the visible range, with POC and value area).

The formulas follow TradingView's built-ins: SMA-seeded EMA/RMA, population standard deviation, and Pine's `ta.supertrend` and `ta.sar`.

The tests check every indicator three ways:

- against hand-computed values;
- against the StockCharts/Wilder RSI table;
- against independent reference implementations.

They also check that streaming updates give exactly the same result as a full recompute.

To add an indicator, call `registerIndicator(def)` with an `IndicatorDef`:

- `compute(ctx)` fills `out[k][from..len)`.
- Optional `states` holds per-bar internal buffers, so recursive indicators can be updated one bar at a time.
- Optional `outputs`, `fills`, `levels` and `range` describe how it is drawn.
- Use `draw()` instead to paint it yourself.

`computeIndicator(type, bars)` runs an indicator outside a chart, for example on the server.

### Drawings

There are 17 tools: trend, ray, extended line, horizontal line, horizontal ray, vertical line, parallel channel, rectangle, Fibonacci retracement, trend-based Fibonacci extension, price range, date range, measure, long position, short position, text/note and arrow.

A drawing is plain JSON: `{ id, type, points: [{ time, price }], style?, text?, quantity?, locked?, hidden? }`. Points are anchored in data space (UTC seconds and price), so drawings stay put across zoom levels, intervals and devices. Future times are extrapolated by the interval. The position tools show target and stop distances, percentages, R:R and P&L when a `quantity` is set.

### Theme

`darkTheme` matches the desktop tokens: graphite neutrals, amber `#e0a336` as the only accent, up `#26b67c` and down `#f0444f`. The indicator palette contains no blue. There is also a `lightTheme`. Lines are snapped to device pixels (`crispLine`), so 1 px lines stay crisp at any DPR.

## Painter contract

```ts
interface Painter {
  readonly pixelRatio: number
  beginFrame(w, h); endFrame(); save(); restore(); translate(x, y); clipRect(x, y, w, h)
  setFillColor(c); setFillLinearGradient(x0, y0, x1, y1, c0, c1); setStrokeColor(c)
  setLineWidth(w); setLineDash(dash); setAlpha(a)
  beginPath(); moveTo; lineTo; rect; arc; closePath; fill(); stroke(); fillRect(x, y, w, h)
  setFont(size, weight); measureText(text); fillText(text, x, y, align, baseline)
}
```

Coordinates are in media units: CSS px on the web, points on iOS. `pixelRatio` is used only for snapping. The renderers put all the bars of one color into a single path, and the hot loops allocate nothing.

`RecordingPainter` records a render list, which the tests use to assert what was drawn. `NullPainter` measures the engine on its own, without a rasterizer.

### CanvasPainter

`new CanvasPainter(ctx, devicePixelRatio, fontFamily)`. The host sets the canvas backing store to `css × dpr`. The painter skips redundant state changes and caches text widths and gradients. `createDomChart` does all of this for you:

- three stacked canvases;
- `ResizeObserver` and DPR change tracking;
- a `requestAnimationFrame` loop that runs only while something is dirty or animating;
- DOM input mapped to gestures (Pointer Events, ctrl+wheel as a trackpad pinch, two-finger touch pinch, long-press);
- keyboard handling.

### SkiaPainter (One `UI.Canvas` / `UI.Drawing`)

The adapter is written against the `UI.Drawing` contract that ships with one 3.18 (`.one/types/packages/one/src/ui/drawing/contract.d.ts`). It is typed structurally in `adapters/skia/oneDrawing.ts`, so this package does not depend on `one`. Things worth knowing:

- **Dashes:** the contract has no dash path effect, so dashed strokes are split into segments in JS.
- **Text:** there is no `drawText`, so text uses the paragraph API (`ParagraphBuilder.Make → addText → build → layout`). Paragraphs are cached in a bounded LRU and disposed on eviction. `measureText` uses `getMaxIntrinsicWidth()`.
- **Paths** are recorded into a flat command buffer and passed on as one SVG path string (`Path.MakeFromSVGString`) on each `fill()` and `stroke()`: a native call per point costs more than the drawing. Paths a string can't carry (arcs, NaN) are replayed into a new `PathBuilder` instead. Rects are emitted as move/line/close, so no `Rect` object is allocated per bar.
- **Layer caching:** `SkiaChartSurface` records each layer into a `Picture` (`PictureRecorder`) and replays the cached pictures until a layer is invalidated. A crosshair move re-records only the overlay. On iOS and macOS, One replays pictures on the GPU off the main thread.

## Integrating into the desktop app

This is how `apps/desktop/src/renderer/src/panels/Chart.tsx` uses it:

1. **Mount.** Call `createDomChart(host.current, { symbol, interval: period, session: US_EQUITY_SESSION, tickSize, … })` on mount, and `destroy()` on unmount. The engine draws its own legend, so the panel's HTML legend and the `tzShift` hack go away. The engine formats times in the session's time zone.
2. **Candles.** On `tasty.on('candles')`, call `engine.setBars(u.candles)` for a snapshot and `engine.updateBar(b)` for each streamed candle. The `Candle` shape already matches `{ time (s), open, high, low, close, volume }`.
3. **Positions.** Pass `useAccount().positions` filtered by `streamerSymbol` to `setPositions`. Use `multiplier` for options and futures.
4. **Orders.** Pass working orders for the symbol to `setOrders`.
   - Send `onOrderDrag(id, price, at)` through the existing replace flow (dry-run review, then send). The order stays at the dragged price until the next `setOrders` confirms or rejects it.
   - In read-only mode, set `draggable: false` and `cancellable: false`.
5. **Persistence.** Store `engine.getState()` in the panel params (`update({ chart: state })`) or per symbol. Drawings are JSON and can later sync through the central server.
6. **Toolbar.** Use the toolbar in `demo/main.ts` as the template: series type, indicators, scale modes and drawing tools.

## Integrating into the iOS app (One)

```tsx
import * as UI from 'one/ui'
import { Gestures, useGesture } from 'one/gestures'
import { ChartEngine } from '@tasty-desk/charts'
import { SkiaChartSurface, chartGesturePlan } from '@tasty-desk/charts/skia'

const engine = new ChartEngine({ symbol, interval: '5m', session: US_EQUITY_SESSION })
const surface = new SkiaChartSurface(engine, UI.Drawing, { pixelRatio: 3 })   // screen scale
surface.start()                                   // 1 s ticks for the countdown

function ChartView({ width, height }: { width: number; height: number }) {
  const ref = useGesture(chartGesturePlan(engine, Gestures))
  return (
    <div ref={ref} style={{ touchAction: 'none' }}>
      <UI.Canvas width={width} height={height} signals={[surface.signal]} draw={(c) => surface.draw(c, width, height)} />
    </div>
  )
}
```

- `UI.Canvas` redraws whenever `surface.signal` fires. The engine fires it through `onRequestRender`, and it keeps firing while a kinetic scroll is running.
- On the iPhone Duo foldable, pass the new size to `draw` when the fold changes. The engine relayouts. Because state and drawings are JSON, the same chart state moves between the phone and desktop.

## Performance

Engine CPU per frame, from `pnpm bench`. This is Node 24 on Apple Silicon with `NullPainter`, 5,004 visible 1-minute bars (20k loaded), and a 2560×1300 @2x viewport:

| Frame | median | p95 | retained heap |
|---|---|---|---|
| Full repaint, 3 layers, candles + volume | 0.16 ms | 0.32 ms | ~200 B/frame (axis label strings) |
| Main layer only (data tick) | 0.08 ms | 0.09 ms | 0 |
| Overlay only (crosshair move) | <0.01 ms | <0.01 ms | 0 |
| Full repaint + EMA, VWAP, BB, RSI, MACD, Ichimoku | 0.52 ms | 0.70 ms | ~25 B/frame |
| Tick → 6 indicators incremental → repaint | 0.43 ms | 0.46 ms | |

In the browser, from `pnpm screenshots` → `docs/bench-browser.json`. This is headless Chromium with real `CanvasPainter`s at the same viewport, 4,928 visible bars, and `performance.now()` rounded to 0.1 ms:

| Frame | median | p95 |
|---|---|---|
| Full repaint, 3 layers | 0.7 ms | 0.9 ms |
| Overlay only | 0.0 ms | 0.1 ms |
| Full repaint + EMA, BB, RSI, MACD | 1.2 ms | 1.4 ms |

These are main-thread costs, including Canvas 2D command submission. GPU rasterization happens off-thread and is not included. A 120 Hz frame is 8.3 ms.

Indicators over 100k bars take 0.5–9 ms for a full compute; Ichimoku takes 27 ms because of its rolling windows. An incremental last-bar update takes 0.04–1.8 µs per indicator.

## Not done yet / known limits

- **One adapters: run on macOS, not yet on iOS.** `SkiaChartSurface` and the gesture plan run in a One 3.18 macOS app (`spikes/one-desktop`, see its REPORT.md): candles, EMA, VWAP, volume, position lines and the countdown tag draw correctly, and a mouse drag pans. Running it there found one bug, now fixed: `SkiaPainter.beginFrame()` cleared the canvas, and inside a layer Picture that clear replays as a full clear that wiped the layers below (only the overlay was visible). The surface now records layers with `clearOnBegin: false`. Not yet run on iOS. Trackpad wheel scrolling on One/macOS is not mapped: only pinch-with-wheel is. On macOS the chart surfaces add about 240 MB of physical footprint for two charts, most of it outside the paragraph cache (likely Skia's GPU resource cache).
- **Drawings:**
  - Drawings live in the main pane only.
  - No undo/redo.
  - No style editor UI. Styles are settable through `updateDrawing`.
  - Text editing is a double-click callback for the app to handle.
- **Indicators:**
  - No indicator-on-indicator.
  - Volume profile covers the visible range only (no fixed or session range).
  - Compare supports one symbol only.
- **Axes:**
  - Price-axis tick labels are not hidden under axis tags.
  - Sessions have no holiday calendar.
  - `1M` uses a nominal month to extrapolate drawing times into the future.
- **Demo data:** the demo makes intraday data from 1-minute bars only, so the engine's `1s` support is exercised in unit tests but not in the demo.
- **Desktop:** wired into the desktop's Chart panel (`apps/desktop/src/renderer/src/panels/Chart.tsx`). Price alerts too: a line per alert that waits, dragged to another price.

## Repo notes

This package is part of the repo's pnpm workspace and uses its lockfile. Nothing in it depends on the other packages.

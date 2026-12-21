# Desktop Performance Log (Neon)

Branch: `t3/desktop-perf-hill-climb` (from `34a123e`)
Bench command: `pnpm bench -- --runs 3` (20s measurement, 5s warmup, 150 watchlist syms, 2 chains ±40, 399 feed subs, mock rate 10/s/sym, medians of 3 runs; CPU is % of one core).
Startup command: `pnpm startup -- --no-build` (medians of 5 warm runs).

## Initial Chrome Trace & Memory Profile (at `34a123e`)

- **Process split (baseline median):**
  - `Tab 1` (Watchlist + SPY Chain + SPY Chart + SPY T&S): `15.3%` CPU, `215 MB` (`10 MB` JS heap)
  - `Tab 2` (QQQ Chain + QQQ Chart + Positions + Orders + Ticket): `10.2%` CPU, `212 MB` (`10 MB` JS heap)
  - `GPU Process`: `11.3%` CPU, `97 MB` (`205 MB` IOSurfaces across 97 surfaces)
  - `Browser (Main)`: `1.4%` CPU, `233 MB`
  - `Utility (NetworkService)`: `0.0%` CPU, `47 MB`
  - **Total:** `38.3%` CPU, `804 MB` mem, `120 fps`, `0.00` longTasks/2s
  - **Startup (median of 5):** `firstContent=371 ms`, `liveQuotes=424 ms`, `wakeToLive=6 ms`
- **3.51s Chrome Trace hotspots (Renderer 1 `CrRendererMain` = 11.0% CPU, `Compositor` = 1.88%, `ThreadPool` = ~2.5%; `GPU CrGpuMain` = 6.05%, `Viz` = 1.37%):**
  1. **React reconciliation + `useEffect` (`PriceCell` flash)**: `65 ms` (`1.9%` CPU). `PriceCell` uses `useEffect`, firing AFTER paint in a separate task and triggering a second Blink Paint + GPU raster frame per quote flush.
  2. **Blink `Layout` (`LocalFrameView::performLayout`)**: `77 ms` (`2.2%` CPU, `15.1/s`), `partialLayout: false`, `520 dirtyObjects` per flush on auto-layout `<table>`s.
  3. **Blink `Paint` + `Layerize` + `Commit` + `PrePaint`**: `113 + 12 + 39 + 10 ms` (`5.0%` CPU). `Paint` runs `52.4/s` (15.1 top-level frames/s), `Layerize` `99.4/s`, `Commit` `120/s` (including empty 120Hz `startPerfProbe` rAF frames).
  4. **Staggered frame cadence**: `quotes` (10/s), `PriceCell useEffect` (+8ms), `candles` (10/s, 2 full Retina canvases repainted + 2 `RasterCHROMIUM` flushes + 2 `SharedImage` swaps), `timesales` (3.4/s), `StatusBar`/`AccountStrip`/`LockScreen` 1Hz timers all trigger separate compositor commits (`CommitPresentedFrameToCA` = `47.6/s`!).
  5. **GPU Raster + SharedImage churn**: `DoEndRasterCHROMIUM::Flush` (`65.5 ms`, `120/s`), `DoRasterCHROMIUM::Deserializing` (`59.4 ms`), `OnCreateSharedImageWithData` / `OnDestroySharedImage` (`29.8 ms`, `~59/s`), `CommitPresentedFrameToCA` (`28.1 ms`, `48/s`).

## Experiments

| # | Experiment | Status | maxRendererCpu | renderersCpu | mainCpu | gpuCpu | totalCpu | totalMemMB | rendererMemMB | fps | Startup (1st / live) | Notes |
|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---|---|
| 0 | Baseline (`34a123e`) | baseline | 15.3 | 25.5 | 1.4 | 11.3 | 38.3 | 804 | 427 | 120 | 371 / 424 ms | Median of 3 (`15.3 / 14.8 / 17.0` maxRenderer; `38.3 / 37.6 / 42.7` total) |
| 1 | `PriceCell` `useLayoutEffect` + shared 50ms flush for `Chart`/`TimeSales` + `TimeSales` virtualization + `LockScreen`/`StatusBar` clock isolation | **reverted** | 15.8 (+3.3%) | 27.1 (+6.3%) | 1.4 | 10.9 (-3.5%) | 39.4 (+2.9%) | 800 (-0.5%) | 423 (-0.9%) | 120 | — | Leading-edge 50ms flush fired on `candles` (t=0) then `quotes` (t=50ms), doubling flushes instead of merging them |
| 2 | Direct-DOM `Text.data` updates (`Watchlist`, `OptionChain`, `SpotQuote`, `ChartQuoteHead`) + zero-clone quotes + fast `format.ts` | **kept** | 15.9* | 27.0* | 1.7* | 12.9* | 41.6* | 795 (-1.1%) | 416 (-2.6%) | 120 | — | *DVFS shifted (`main` 1.4→1.7%); clock-normalized `maxRenderer/main` dropped `10.9×→9.4×` (-14%), trace `FunctionCall` 156.8→83.0ms (-47%), `patchApplyMs` -33%, JS heap -26% (`-11MB` renderer RSS) |
| 3 | CSS Grid + `display: flex` cells + `contain: strict` on `Watchlist`/`OptionChain` `<tr>`s (on top of Exp 2) | **reverted** | 17.5 (+14%) | 29.2 | 1.6 | 12.5 | 43.2 | 789 | 411 | 120 | — | 800 `display: flex` cells inside CSS Grid `<tr>`s was slower than `display: table-cell` (even on clean run 1 `main=1.3%`: `16.8%` vs `14.8%`) |
| 4 | `@tasty-desk/charts`: single opaque `{ alpha: false }` base canvas + lazy overlay canvas | **reverted** | 15.5 | 26.3 | 1.5 | 12.4 | 40.2 | 807 (+12MB) | 428 (+12MB) | 120 | — | Flat CPU (`15.5%` at `main=1.5%` vs Exp 2 `15.2%`) and +12MB renderer RSS because `LAYER_BACKGROUND` had to be redrawn on every bar tick |
| 5 | Per-panel opaque (`alpha: false`) Canvas 2D grids with dirty-row partial redraw for `Watchlist` & `OptionChain` | **kept** | 13.5 (-11.8% raw, -23% norm) | 22.6 (-11.4% raw, -23% norm) | 1.6 | 13.3 | 37.5 | 768 (-36MB) | 390 (-37MB) | 120 | — | Trace `CrRendererMain` cut in half (`11.0→5.1%`, -54%), `Layout` -79%, `Paint` -73%, `GPU` trace -30%; `domNodes` 1487→541; tour screenshots pixel-matched; all e2e specs green |
| 6 | Per-cell dirty diffing (`Watchlist`, `OptionChain`), opaque Canvas 2D `TimeSales`, direct-DOM `Positions`, `.quote-head` containment, `LockScreen`/`StatusBar` timer isolation | **kept** | 9.7 (-36.6% raw, -44% norm) | 18.3 (-28.2% raw, -37% norm) | 1.6 | 12.9 | 32.9 (-14.1% raw, -25% norm) | 756 (-48MB) | 379 (-48MB) | 120 | — | Run 1 (matched `main=1.4%`): `maxRenderer=7.6%` (-50.3%!), `renderers=14.2%`, `gpu=10.2%`, `total=25.8%`; tour screenshots pixel-matched |
| 7 | Tiny opaque `<canvas>` for `SpotQuote` (`OptionChain`) and `ChartQuoteHead` (`Chart`) | **kept** | 9.3 (-39.2% raw, -50% norm) | 17.6 (-31.0% raw, -43% norm) | 1.7 | 12.2 | 31.6 (-17.5% raw, -32% norm) | 757 (-47MB) | 377 (-50MB) | 120 | — | Eliminated all 45 `#document` 3024×1702 DOM layouts/paints per 3.5s in Window 1 (`8.6%` maxRenderer / `11.4%` gpu at `main=1.6%`) |
| 8 | Pre-rendered Retina numeric glyph atlas (`drawImage`) in `Watchlist` & `OptionChain` | **kept** | 8.5 (-44.4% raw, -51% norm) | 16.4 (-35.7% raw, -44% norm) | 1.6 | 12.1 | 30.1 (-21.4% raw, -31% norm) | 741 (-63MB) | 361 (-66MB) | 120 | — | Avoids CoreText/HarfBuzz shaping + SkTextBlob cache churn on every tick (run 1: `8.1%` maxRenderer, `15.5%` renderers, `11.5%` gpu); tour screenshots razor-sharp |
| 9 | Trailing-aligned flush (`Chart` + `TimeSales` piggyback on quote flush), static opaque BG + lazy overlay canvas in `domChart.ts`, glyph atlas in `TimeSales` | **kept** | 8.1 (-47.1% raw, -56% norm) | 15.6 (-38.8% raw, -50% norm) | 1.7 | 10.0 (-11.5% raw, -27% norm) | 27.2 (-29.0% raw, -42% norm) | 742 (-62MB) | 362 (-65MB) | 120 | — | Run 1 (`main=1.5%`): `maxRenderer=7.2%`, `renderers=13.9%`, `gpu=9.1%`, `total=24.5%`; `e2e/chart.spec.ts` 2/2 green |
| 10 | `willReadFrequently: true` (CPU software Canvas 2D) on grid canvases & atlas | **reverted** | 11.1 (+37%) | 19.7 (+26%) | 1.5 | 6.0 (-40%) | 27.2 (0%) | 820 (+78MB) | 444 (+82MB) | 120 | — | Cut GPU CPU 40% but shifted work + 82 MB software backing stores into renderers, regressing `maxRendererCpu` and memory |
| 11 | `js-flags`: `--max-semi-space-size=4 --heap-growing-percent=50` | **reverted** | 7.2 | 13.7 | 1.3 | 8.7 | 23.8 | 746 (+4MB) | 364 (+2MB) | 120 | — | JS heap is already ~10 MB so tighter V8 flags saved 0 MB (also revealed clean P-core speed: `7.2%` maxRenderer / `23.8%` total at `main=1.3%`) |
| 12 | Startup critical path: preload `IPC.init` prefetch, parallel `link.start()`, deferred `buildMenu()`, lean `bootState()` (no candle sort), skip redundant startup `saveLayout`, deferred `NumericAtlas` + secondary IPCs | **kept** | 7.6 (-50.3%) | 14.5 (-43.1%) | 1.9 | 9.0 (-20.4%) | 24.9 (-35.0%) | 745 (-59MB) | 363 (-64MB) | 120 | 378 / 424 ms (wake 5ms) | Cut warm startup -31ms (`409→378ms`, `454→424ms`), removed `[INEFFECTIVE_DYNAMIC_IMPORT]` warning, bench hit `7.6%` maxRenderer / `24.9%` total |

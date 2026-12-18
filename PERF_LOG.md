# Renderer Performance Log

Benchmark command: `env -u ELECTRON_RUN_AS_NODE node scripts/bench.mjs --runs 3 --seconds 15 --warmup 4` (medians of 3 runs, CPU is % of one core). Load: 150 watchlist symbols, 2 chains ±40, 1436 feed subs, ~6,700 events/s.

| # | Experiment | Status | maxRendererCpu | renderersCpu | mainCpu | gpuCpu | totalCpu | totalMemMB | rendererMemMB | Notes / Why |
|---|---|---|---:|---:|---:|---:|---:|---:|---:|---|
| 0 | Baseline (`e5655ed`) | baseline | 105.8 | 147.5 | 1.6 | 34.8 | 184.2 | 1061 | 719 | `longTasksPer2s=0.00`, 1436 subs, 6711 ev/s |
| 1 | Replace `PriceCell` `offsetWidth` reflow & CSS `@keyframes` flash with shared timed class sweep | **kept** | 24.3 (-77.0%) | 39.1 (-73.5%) | 2.1 | 12.7 (-63.5%) | 54.0 (-70.7%) | 846 (-20.3%) | 505 (-29.8%) | Eliminated forced reflows & 120Hz background repaints |
| 2 | Virtualize `Watchlist` & `OptionChain` rows (keeping full subs) + isolate spot/chart header quotes & stabilize `StrikeRow` click callbacks | **kept** | 14.1 (-42.0%) | 23.3 (-40.4%) | 1.4 | 10.4 (-18.1%) | 35.1 (-35.0%) | 776 (-8.3%) | 432 (-14.5%) | Only visible rows + overscan rendered; 1436 subs unchanged |
| 3 | Virtualized ring-buffer + pooled direct-DOM `TimeSales` | rejected | 13.5 (-4.3%) | 22.7 (-2.6%) | 1.4 | 9.8 (-5.8%) | 33.8 (-3.7%) | 777 (+0.1%) | 430 (-0.5%) | Below 5% threshold on `maxRendererCpu` (SPY prints only ~3–4/s in sim; revisit later when total CPU is lower) |
| 4 | Direct DOM updates (`Text.data`) for `Watchlist` & `OptionChain` rows | rejected | 19.4 (+37.6%) | 33.2 (+42.5%) | 2.5 | 15.0 (+44.2%) | 50.8 (+44.7%) | 786 (+1.3%) | 427 (-1.2%) | Runs 2–3 hit host contention (`main` 2.5–2.9%); quiet run 1 was `13.4` (-5.0%), confirming JS is <1% core and Blink paint/layout dominates |
| 5 | Coalesce `quotes.ts` `notify()` (85ms leading+trailing) + align `flashCell` sweep to flush | **kept** | 13.1 (-7.1%) | 22.0 (-5.6%) | 1.4 | 8.7 (-16.3%) | 31.8 (-9.4%) | 770 (-0.8%) | 425 (-1.6%) | Skips off-screen symbols with no listeners; removes unaligned 80ms flash sweep timer |
| 6 | `table-layout: fixed`, `border-collapse: separate`, `contain: style layout` on `<td>` | rejected | 19.6 (+49.6%) | 33.6 (+52.7%) | 2.6 | 12.4 (+42.5%) | 48.5 (+52.5%) | 786 (+2.1%) | 439 (+3.3%) | Quiet run 1 was `13.8` vs `13.1` (+5.3%); `tabular-nums` already avoids reflow and per-cell `contain` + `text-overflow` added clip overhead (runs 2–3 contended) |
| 7 | `Chart.tsx` opaque background, cached `tzShift`, align candle updates to `onQuoteFlush` | rejected | 19.8 (+51.1%) | 35.0 (+59.1%) | 3.0 | 13.2 (+51.7%) | 51.8 (+62.9%) | 790 (+2.6%) | 441 (+3.8%) | Quiet run 1 was `13.1` vs `13.1` (0.0%); chart canvas is already negligible (runs 2–3 hit low-freq/E-core state, `main=3.0%`) |
| 8 | Opaque `.scroll` (`background: var(--panel)`), `overscan=1`, fast `format.ts` (`toFixed` + cached `fmtTime`), flush-aligned ring-buffer `TimeSales` | rejected | 19.5 (+48.9%) | 34.4 (+56.4%) | 3.0 | 13.1 (+50.6%) | 50.5 (+58.8%) | 775 (+0.6%) | 433 (+1.9%) | Contended/E-core state (`main=3.0%`); matched-state `19.5` vs Exp 7 `19.8` (-1.5%), well under 5% threshold |

## Remaining CPU Breakdown (1-run diagnostic on Exp 5, `--seconds 6 --warmup 2`, `main≈2.0–2.3%`)

| Variant | maxRendererCpu | renderersCpu | gpuCpu | What it isolates |
|---|---:|---:|---:|---|
| Full (Exp 5) | 12.2 | 21.2 | 9.2 | Full renderer workload |
| No `flashCell` | 12.9 | 21.2 | 8.7 | Flash scheduler is ~0% renderer CPU (~0.5% GPU) |
| No quote `notify()` | 6.3 | 10.8 | 5.7 | Quote-driven updates (React + DOM + Blink paint/raster) = ~5.9% `maxRendererCpu` |
| No quote `notify()` + no `startPerfProbe` rAF | 3.9 | 6.1 | 5.1 | Benchmark probe 120Hz `rAF` = ~2.4% `maxRendererCpu`; remaining ~3.9% is IPC + Chart + TimeSales + Electron idle |

## Notes
- On Apple Silicon under low CPU load / background host activity (load avg ~6), runs 2–3 occasionally shift into a lower-frequency/E-core scheduling regime where `mainCpu` jumps from `~1.4%` to `~2.5–3.0%` and all processes scale up ~1.5–2×.
- With Exp 4's direct-DOM test, `patchApplyMsPerSec` (all JS formatting + DOM writes across both windows) was only `8.0 ms/s` (`~0.8%` of one core); the remaining `~5%` of quote-driven renderer CPU is Blink/Skia rasterizing ~75 visible rows of updating text at Retina 2× at 10 Hz.

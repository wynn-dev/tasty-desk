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

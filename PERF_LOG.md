# Renderer Performance Log

Benchmark command: `env -u ELECTRON_RUN_AS_NODE node scripts/bench.mjs --runs 3 --seconds 15 --warmup 4` (medians of 3 runs, CPU is % of one core). Load: 150 watchlist symbols, 2 chains ±40, 1436 feed subs, ~6,700 events/s.

| # | Experiment | Status | maxRendererCpu | renderersCpu | mainCpu | gpuCpu | totalCpu | totalMemMB | rendererMemMB | Notes / Why |
|---|---|---|---:|---:|---:|---:|---:|---:|---:|---|
| 0 | Baseline (`e5655ed`) | baseline | 105.8 | 147.5 | 1.6 | 34.8 | 184.2 | 1061 | 719 | `longTasksPer2s=0.00`, 1436 subs, 6711 ev/s |
| 1 | Replace `PriceCell` `offsetWidth` reflow & CSS `@keyframes` flash with shared timed class sweep | **kept** | 24.3 (-77.0%) | 39.1 (-73.5%) | 2.1 | 12.7 (-63.5%) | 54.0 (-70.7%) | 846 (-20.3%) | 505 (-29.8%) | Eliminated forced reflows & 120Hz background repaints |
| 2 | Virtualize `Watchlist` & `OptionChain` rows (keeping full subs) + isolate spot/chart header quotes & stabilize `StrikeRow` click callbacks | **kept** | 14.1 (-42.0%) | 23.3 (-40.4%) | 1.4 | 10.4 (-18.1%) | 35.1 (-35.0%) | 776 (-8.3%) | 432 (-14.5%) | Only visible rows + overscan rendered; 1436 subs unchanged |

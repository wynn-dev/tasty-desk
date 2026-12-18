# Pipeline / IPC / Memory Performance Log

Branch: `perf/pipeline` (from `tasty-desk` @ `e5655ed`)
Command: `env -u ELECTRON_RUN_AS_NODE node scripts/bench.mjs --runs 3 --seconds 15 --warmup 4`
All CPU numbers are % of one core (median of 3 runs). Lower is better.

| # | Experiment | Status | maxRendererCpu | renderersCpu | mainCpu | gpuCpu | totalCpu | totalMemMB | rendererMemMB | mainMemMB | gpuMemMB | patchApplyMs/s | Notes |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 0 | Baseline (`e5655ed`) | base | 103.6 | 143.1 | 1.4 | 33.4 | 177.7 | 1052 | 694 | 207 | 104 | 1.42 | 1.7M unminified renderer JS + 2.9M map; Tab1 488MB/105%, Tab2 247MB/38% (Tag16=316MB/95MB) |
| 1 | `electron.vite.config.ts`: minify (oxc) + `sourcemap: false` in prod | rejected | 109.0 | 151.2 | 1.6 | 35.6 | 188.2 | 1076 | 717 | 195 | 103 | 1.33 | Cut bundle 1.7M→826K & removed 2.9M map, but within noise (+24MB tot, +8% cpu); sourcemaps not loaded without DevTools |
| 2 | `js-flags`: `--optimize-for-size` | rejected | 194.3 | 262.6 | 1.6 | 33.0 | 297.5 | 829 | 490 | 194 | 100 | 1.62 | Huge mem win (-223MB tot / -204MB rend, proving V8/Oilpan bloat), but +119% renderersCpu & fps 119→109 |
| 3 | `js-flags`: `--max-semi-space-size=4 --heap-growing-percent=30` | rejected | 157.7 | 216.8 | 1.4 | 33.6 | 251.8 | 898 | 554 | 194 | 103 | 1.36 | -154MB tot / -140MB rend, but +74% renderersCpu (likely premature promotion from tiny 4MB semi-space) |
| 4 | Packed `Float64Array` quote wire format + per-window interned IDs + bitmask dirty tracking + skip no-op patches | kept | 104.5 | 145.4 | 1.4 | 34.2 | 180.8 | 999 | 657 | 195 | 101 | 0.94 | -53MB tot (-5.0%), -37MB rend (-5.3%), -12MB main, -34% patchApplyMs/s (1.42→0.94); screenshots verified |
| 5 | `js-flags`: `--heap-growing-percent=50` (default semi-space) | rejected | 139.2 | 199.3 | 1.4 | 34.9 | 235.7 | 849 | 505 | 196 | 100 | 0.99 | -150MB tot / -152MB rend vs Exp 4 (fps still 119.4!), but +54% renderersCpu (concurrent GC threads) |
| 6 | `js-flags`: `--heap-growing-percent=150` (default semi-space) | rejected | 116.5 | 162.4 | 1.4 | 34.7 | 198.4 | 904 | 558 | 195 | 103 | 0.90 | -95MB tot (-9.5%) / -99MB rend (-15.1%) vs Exp 4 (fps 119.4), but +11.7% renderersCpu (145→162) |
| 7 | `js-flags`: `--memory-balancer` | rejected | 279.2 | 520.6 | 1.5 | 36.6 | 558.9 | 958 | 597 | 196 | 105 | 1.29 | Catastrophic CPU spike (145→521% renderersCpu) for only -41MB tot |
| 8 | Chromium `disable-features` (unused services) + `disable-http-cache` + `v8CacheOptions: 'none'` | rejected | 103.2 | 143.3 | 1.4 | 33.1 | 177.8 | 998 | 653 | 195 | 102 | 0.89 | Flat vs Exp 4 (within noise: -1MB tot, -4MB rend, -2% cpu); confirms Exp 4 gains are reproducible |

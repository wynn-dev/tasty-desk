# Pipeline / IPC / Memory Performance Log

Branch: `perf/pipeline` (from `tasty-desk` @ `e5655ed`)
Command: `env -u ELECTRON_RUN_AS_NODE node scripts/bench.mjs --runs 3 --seconds 15 --warmup 4`
All CPU numbers are % of one core (median of 3 runs). Lower is better.

| # | Experiment | Status | maxRendererCpu | renderersCpu | mainCpu | gpuCpu | totalCpu | totalMemMB | rendererMemMB | mainMemMB | gpuMemMB | patchApplyMs/s | Notes |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 0 | Baseline (`e5655ed`) | base | 103.6 | 143.1 | 1.4 | 33.4 | 177.7 | 1052 | 694 | 207 | 104 | 1.42 | 1.7M unminified renderer JS + 2.9M map; Tab1 488MB/105%, Tab2 247MB/38% (Tag16=316MB/95MB) |
| 1 | `electron.vite.config.ts`: minify (oxc) + `sourcemap: false` in prod | rejected | 109.0 | 151.2 | 1.6 | 35.6 | 188.2 | 1076 | 717 | 195 | 103 | 1.33 | Cut bundle 1.7M→826K & removed 2.9M map, but within noise (+24MB tot, +8% cpu); sourcemaps not loaded without DevTools |
| 2 | `js-flags`: `--optimize-for-size` | rejected | 194.3 | 262.6 | 1.6 | 33.0 | 297.5 | 829 | 490 | 194 | 100 | 1.62 | Huge mem win (-223MB tot / -204MB rend, proving V8/Oilpan bloat), but +119% renderersCpu & fps 119→109 |
| 3 | `js-flags`: `--max-semi-space-size=4 --heap-growing-percent=30` | rejected | 157.7 | 216.8 | 1.4 | 33.6 | 251.8 | 898 | 554 | 194 | 103 | - | -154MB tot / -140MB rend, but +74% renderersCpu (likely premature promotion from tiny 4MB semi-space) |
| 4 | Packed `Float64Array` quote wire format + per-window interned IDs + bitmask dirty tracking + skip no-op patches | kept | 104.5 | 145.4 | 1.4 | 34.2 | 180.8 | 999 | 657 | 195 | 101 | 0.94 | -53MB tot (-5.0%), -37MB rend (-5.3%), -12MB main, -34% patchApplyMs/s (1.42→0.94); screenshots verified |

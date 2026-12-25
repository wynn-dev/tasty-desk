# Performance: startup budgets and dense tables

**Simulator results, not phone measurements.** iPhone Duo, iOS 27.2, local `tdsrv --simulator` over loopback. The measured display interval was 16.7 ms (60 Hz); these runs say nothing about meeting 8.3 ms at 120 Hz on hardware.

## Cold launch: paired desk

One 3.18.0, Xcode 27.3, Apple M6 (12 CPUs). Release simulator builds without diagnostics or test hooks, cached desk, no biometric challenge. Compared the original mobile branch (`480f14d`) with the single-start build including the native watchlist editor, **before** the protocol v2 integration. No other builds during sampling. `simctl launch --terminate-running-process` starts a new process, not a cold OS or a fresh install. [Individual timings and host load](bench/cold-duo.csv) include three runs of the experiment; medians below pool the successful relaunches, not the first launch after replacing the binary.

| Median of 17 launches per build (ms) | Original | Single start | Budget |
|---|---:|---:|---:|
| Process → `jsStart` | 1,220 | 1,199 | |
| `jsStart` → cached content | 149 | 131 | |
| `jsStart` → live | 199 | 173 | |
| **Process → cached content** | **1,380** | **1,335** | 400 |
| **Process → live** | **1,420** | **1,370** | 1,000 |

**Both budgets still miss.** The small timing difference is not a reliable speedup: one of the three comparisons went the other way. The reproducible improvement is avoiding duplicate work. Two effects called `start()` on the same mount, both reached the native device key lookup and the original client opened **two established sockets**. This also hit the simulator server's connection rate limit during repeated launches. The app now starts once; pairing already owns its connection. The v2 client independently checks for a competing connection after the key lookup.

**Protocol v2 follow-up.** Same method, unfolded Duo, six relaunches per build after a warm-up. Higher host load (one-minute averages 8.38–8.51 before, 9.59–11.41 after); compare within this pair, not across machines or series. Both builds had one socket. In every launch the app process logged four `SecItemCopyMatching_ios` events before the change and three after: only one initial device key lookup before the asynchronous signature instead of two. This avoids duplicate work, not a change to the key or authentication policy.

| Median (ms) | v2 integration (`8510885`) | Single start + editor |
|---|---:|---:|
| Process → `jsStart` | 1,457 | 1,394 |
| `jsStart` → cached content | 174 | 170 |
| `jsStart` → live | 221 | 210 |
| Process → cached content | 1,668 | 1,579 |
| Process → live | 1,701 | 1,618 |

To reproduce, build with `one check && one build --target ios-simulator`, install on a booted simulator, pair to a read-only simulator server, and let the cache populate. From `apps/mobile` run `UDID=<simulator> TD_SIM_PORT=<loopback-port> N=6 node scripts/cold.mjs`. The optional port checks the app's established socket count at first live data. Omit it for an old build that opens two. Allow for the server's authentication rate limit between groups. `jsStart` is evaluation of `lib/perf.ts`, **not** the first JS instruction. Content is the second animation callback after mount; live is a frame callback after the first quote batch. Neither is a pixel measurement. With lock on open the cover remains above the cached desk until successful unlock.

### Where the time goes

- An Apple `sample` of the launching process (2 s, 2 ms interval, load 7.20/25.92/18.21) found 504 of 688 main-thread samples inside dyld's `prepareSim`, 402 in `dyld_sim` loading dependencies. The pre-marker interval includes iOS simulator loading, One startup and earlier imports. It cannot all be billed to One or removed by moving a React effect.
- The original 84.4 MiB executable linked 57 dependencies. One's AOT input graph had 467 inputs (13.7 MB), including the eagerly imported chart engine and indicators. A temporary single-view control kept the One shell and native process clock but omitted the desk, cache, chart and Skia UI. Even at about 72 MiB and 53 dependencies it reached `jsStart` at **1,220 ms** and content at **1,297 ms** (five relaunches). Loading less UI did not remove the fixed cost. This does not isolate a separate Skia initialization time.
- The launch screen already dismisses automatically. `app/boot.ts` synchronously seeds stores from `One.Storage`; cached rows and bars do not wait for authentication. Starting the connection there instead of on mount did not consistently improve live time, so that experiment was removed. No placeholder, deferred chart or new splash delay. Measure the same release on a phone before attributing the residual time to One itself.

## Streaming and gestures

Same M6 simulator, real simulator-server ticks, canvas renderer, no diagnostics. Two consecutive 300-interval windows per view after warm-up. A temporary `requestAnimationFrame` counter collected intervals and `stats.updates` deltas. CPU is the app process's `ps -o time=` delta divided by elapsed time (100% = one core), excluding simulator system processes. Load is the host's one-minute average at window boundaries.

| View | Updates | CPU | fps | p95 / p99 ms | Frames >25 ms | Load |
|---|---:|---:|---:|---:|---:|---|
| Cover, canvas watchlist (13 symbols) | 230 / 227 | 6.8 / 8.0% | 60 / 60 | 16.7 / 16.7 | 0 / 0 | 4.11 → 4.66 → 4.53 |
| Cover, SPY 5m chart | 61 / 53 | 7.6 / 8.6% | 60 / 60 | 16.7 / 16.7 | 0 / 0 | 4.14 → 4.05 → 3.96 |
| Unfolded desk, both canvases | 226 / 210 | 14.8 / 10.0% | 60 / 60 | 16.7 / 16.7 | 0 / 0 | 5.70 → 5.25 → 5.23 |
| Cover, chart panning | 57 / 55 | 30.6 / 26.7% | 59.6 / 59.8 | 16.7 / 16.7 | 2 / 1 | 4.20 → 4.59 → 4.94 |

The pan alternated 150 pt horizontal strokes over 3 s each with `agent-device`. Panning costs more CPU, but only 3 of 600 intervals exceeded 25 ms. No consistent streaming stall justified changing either renderer. `CADisableMinimumFrameDurationOnPhone` was already enabled; the simulator still delivered 60 Hz.

## Earlier outer-screen startup and resume (M5 Pro)

`scripts/measure-startup.sh` relaunches the app N times, then backgrounds it for 10 s and brings it back N times. The app logs a `TDPERF` line at each milestone. Times are measured from the kernel's process start time (`p_starttime`, read through `DeskKeys.processStartMs`), so they include everything before JavaScript runs. Raw data: [bench/startup-duo-sim.txt](bench/startup-duo-sim.txt).

| Milestone (6 runs each) | Measured | Budget | |
|---|---:|---:|---|
| Process start → `jsStart` | 1,344–1,700 ms | – | simulator loader, One and early imports |
| JS start → first content (cached watchlist, account, chart) | 188–274 ms | – | the app's own share |
| **Cold launch → first content** | **1,542–1,958 ms** | 400 ms | **over budget** |
| **Cold launch → live quotes** | **1,581–2,076 ms** | 1,000 ms | **over budget** |
| JS start → live quotes | 221–382 ms | – | handshake, Secure Enclave signature, subscriptions, first batch |
| **Resume from background → live** | **12–26 ms** | 300 ms | **within budget** |

These launches used agent-device's XCTest runner, not the direct `simctl` method above. After more than 2 s in the background the app replaces the socket immediately rather than waiting for the heartbeat.

## Dense tables: native text rows vs a Skia canvas grid (M5 Pro)

The desktop spike found that One's per-frame relayout and CoreText shaping dominate the CPU for streaming tables. The app has both renderers for the watchlist and the option chain:

- **Text rows:** `FixedList` windowing; each row is a memoized component that re-renders at most once per frame, with imperative flashes.
- **Canvas grid** (`app/grid/CanvasGrid.tsx`):
  - one `UI.Canvas` per table, under a native `UI.Scroll`;
  - the draw callback reads the quote store directly, with no React render per tick;
  - text comes from a 1,500-entry LRU of shaped Skia paragraphs, and parsed colors are cached.

Both are fed by the same store: binary batches are applied off React and published **once per frame** (`lib/quotes.ts`).

**Bench** (`/bench` route in test builds, `scripts/bench-grid.sh`):

- three dense watchlists side by side on the unfolded Duo (951×669 pt), about 54 visible rows;
- a synthetic feed at 100 / 900 / 2000 updates/s;
- 20 s per run, CPU sampled over the middle 15 s;
- an in-app rAF histogram for frame times;
- runs alternate between the two renderers.

Raw data: [bench/grid-duo-sim.txt](bench/grid-duo-sim.txt).

| ~900 updates/s, 3 runs each | Text rows | Canvas grid |
|---|---:|---:|
| fps (60 Hz display) | 55.1–55.5 | **60.0** |
| frame p50 / p95 / p99 | 16.7 / 30–33 / 41–44 ms | **16.7 / 16.7 / 16.7 ms** |
| frames > 25 ms per ~20 s | 71–82 | **0** |
| app process CPU | **3.5–3.8%** | 22.4–24.6% |
| simulator system processes CPU (backboardd, …) | **12–20%** | 70–75% |

- **At 100 and 2000 updates/s the picture is the same.** Text rows drop about 5% of frames even at 80 updates/s; the canvas never drops one. The text-row jank does not depend on the update rate, which matches the spike's finding: any change triggers a relayout that walks the whole tree each frame.
  - Removing the native swipe-action wrappers from dense rows improved text rows a little (p95 26 ms, 56 long frames), not enough.
- **The canvas costs more CPU on the simulator.** It re-records one picture per table each frame while quotes change. On the simulator the picture is also composited by the system processes, which are partly software-rendered in the simulator. On iOS hardware One replays pictures on the GPU off the main thread, so the system-process number should not carry over. The app-process number should be re-measured on a device.

**Decision:** the canvas grid is the default (`AUTO_GRID` in `app/theme.ts`). It is the only renderer that holds every frame under streaming, and frame pacing is what the user sees at 120 Hz.

- **With VoiceOver or Switch Control on, the tables are text rows:** a canvas is one picture to them, and a text row has a button for each bid and ask. Test builds can choose with `grid=text|canvas`.
- **If hardware shows the canvas CPU is too high,** the next steps are:
  - redraw only tables whose visible rows changed;
  - record one picture per row band.

## The 3D volatility surface

The surface is one `UI.Canvas` with no React render while it turns. It is drawn with a flat painter's algorithm (far strips first), because `UI.Drawing` has no vertex or point batches.

**Bench** (`/bench?mode=surface` in test builds): the iPhone Duo simulator on the shared Mac, 12 s per run, the camera turning on every frame, while the feed sends 900 quotes/s. "Draw" is the time inside the draw callback.

| Version | fps | Frames > 25 ms | Draw p50 | Draw p95 |
|---|---:|---:|---:|---:|
| One path per cell (1 run, Mac busy) | 48.4 | – | – | – |
| Neighbouring cells of one shade share a path (2 runs) | 57.2, 59.5 | – | 12.0, 10.3 ms | 15.6, 11.0 ms |
| **Each path sent as one SVG string (2 runs)** | **60, 60** | **0, 0** | **4.7, 6.3 ms** | **5.4, 10.1 ms** |

- **Every `moveTo` and `lineTo` is its own call from JavaScript to native.** Those calls cost more than the drawing. `Path.MakeFromSVGString` passes a whole path in one call and halved the time.
- **Decision:** the surface stays. It holds the simulator's 60 Hz with room to spare. At 120 Hz a frame has 8.3 ms, which the p50 fits and the slower run's p95 does not: measure on a device.

## Other measures in place

- **Quote updates:** coalesced per frame (one `requestAnimationFrame` flush). Rows subscribe per symbol; canvases redraw from one value with no React render.
- **Account totals:** re-render at most 4 times a second, not per tick.
- **Sparklines:** one 15-minute candle snapshot per symbol (subscribe, take the snapshot, unsubscribe), then the live last price moves the final point. There is no candle stream per row.
- **Chart:** `SkiaChartSurface` keeps three cached pictures. A crosshair move re-records only the overlay. Each shape goes over as one SVG string, for the same reason as the 3D surface's.
- **Never blocking the UI thread:** Secure Enclave signing and the Face ID / Touch ID prompt run off the main thread (`Task.detached` in `DeskKeys.swift`).

# Performance: startup budgets and dense tables

All numbers come from the iPhone Duo simulator (iOS 27.2) on an Apple M5 Pro Mac, with a simulator `tdsrv` on the same machine. The simulator's display runs at 60 Hz, so frame numbers are relative to 16.7 ms. **Nothing here was measured on hardware yet.** Re-run the two scripts on an iPhone before trusting the 120 Hz and startup claims.

## Startup and resume

`scripts/measure-startup.sh` relaunches the app N times, then backgrounds it for 10 s and brings it back N times. The app logs a `TDPERF` line at each milestone. Times are measured from the kernel's process start time (`p_starttime`, read through `DeskKeys.processStartMs`), so they include everything before JavaScript runs. Raw data: [bench/startup-duo-sim.txt](bench/startup-duo-sim.txt).

| Milestone (6 runs each) | Measured | Budget | |
|---|---:|---:|---|
| Process start → JS starts | 1,344–1,700 ms | – | One's native runtime, before any app code runs |
| JS start → first content (cached watchlist, account, chart) | 188–274 ms | – | the app's own share |
| **Cold launch → first content** | **1,542–1,958 ms** | 400 ms | **over budget** |
| **Cold launch → live quotes** | **1,581–2,076 ms** | 1,000 ms | **over budget** |
| JS start → live quotes | 221–382 ms | – | handshake, Secure Enclave signature, subscriptions, first batch |
| **Resume from background → live** | **12–26 ms** | 300 ms | **within budget** |

What the numbers say:

- **The app's own part is within budget.** The first frame draws from the One.Storage launch cache, read synchronously at module load, about 190 ms after JS starts. Quotes go live 24–181 ms later on loopback.
- **Resume is far under budget.** If the app was away for more than 2 s, it replaces the socket at once instead of waiting for the heartbeat.
- **Cold start misses both budgets** because of the 1.3–1.7 s before JavaScript runs. That time sits in One's runtime startup on the simulator, not in app code.
  - The launches go through agent-device's XCTest runner, which may add to that time.
  - `one diagnose` cannot capture startup without a diagnostics build.
  - For comparison, the One macOS spike measured 309 ms from launch to first content (spikes/one-desktop/REPORT.md).
  - **Next step:** measure on an iPhone (`one profile` around a cold launch). If the gap holds, raise it with the One team.
- **With lock on open (the default),** the first frame is the lock cover, with the cached desk mounted under it, and Face ID / Touch ID starts at once. The socket connects behind the cover, so the app is live as soon as you are recognized.

## Dense tables: native text rows vs a Skia canvas grid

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

- **Override:** Settings › Display › Dense tables switches to text rows.
- **If hardware shows the canvas CPU is too high,** the next steps are:
  - redraw only tables whose visible rows changed;
  - record one picture per row band.

## Other measures in place

- **Quote updates:** coalesced per frame (one `requestAnimationFrame` flush). Rows subscribe per symbol; canvases redraw from one value with no React render.
- **Account totals:** re-render at most 4 times a second, not per tick.
- **Sparklines:** one 15-minute candle snapshot per symbol (subscribe, take the snapshot, unsubscribe), then the live last price moves the final point. There is no candle stream per row.
- **Chart:** `SkiaChartSurface` keeps three cached pictures. A crosshair move re-records only the overlay.
- **Never blocking the UI thread:** Secure Enclave signing and the Face ID / Touch ID prompt run off the main thread (`Task.detached` in `DeskKeys.swift`).

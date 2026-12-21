# One 3.18 vs Electron for the Tasty Desk desktop

A prototype of the desktop on [One](https://onestack.dev) (CLI 3.18.0) as a native macOS app, measured against the current Electron app (Electron 45.6.1) with the same two-window workload on the same Mac.

## Recommendation: no-go for replacing Electron now. Use One for the iPhone Duo app, and re-evaluate the desktop against the conditions below.

What One does better, measured:

- **Memory: about half.** Physical footprint is 406 MB vs 874 MB, and RSS is 310 MB vs 850 MB. One runs one process; Electron runs five.
- **Launch: faster.** Launch → first content frame is 309 ms vs 470 ms.

Where One falls short:

- **Total CPU is about the same, 44% vs 41% of one core.** In One all of it runs on one thread, the UI thread that also handles input. Electron spreads it over two renderers, a GPU process and a main process, and its busiest process uses 16%.
- **Frame pacing is worse.** One holds 109 fps with a p95 frame of 16.8 ms, so roughly 1 frame in 10 misses a 120 Hz vsync. Electron holds a flat 120 fps with p95 of 9.3 ms and no frame over 25 ms. One shows a few frames over 25 ms each run.
- **One doesn't scale with more windows.** With 4 windows, One's UI thread reached 77% of a core, 80 fps, p95 33 ms, and 137 frames over 25 ms in 20 s. That is a visibly janky desk. A TWS-style multi-monitor setup is exactly the case that matters. (Electron could not be run with 4 windows without changing its app code. Each of its windows is its own renderer process at about 13–16%.)
- **The cost is in One's engine, not the app.** About half the main-thread time is One's native layout and CoreText typesetting of changed text, about a fifth is JS/React, and the rest is native frame work. Binding text to `one/values` (no React render) did not help, and neither did CSS containment or pacing updates across frames (see Ablations).
- **Missing or broken desktop pieces:**
  - There is no docking component. I built one.
  - `one/desktop` cannot place a window or target a display. The generated AppKit SDK can, and the workaround is proven here.
  - `UI.VirtualList` is unusable for streaming rows.
  - Three runtime bugs cost hours: a store notification inside a pointer handler silently ends the handler, `releasePointerCapture` aborts a handler, and render-time reads of module state are memoized.
  - The macOS profiler is a no-op.

**Revisit the desktop when all of these hold:**

1. **Performance.** This bench, with the same harness, shows One's UI thread at or below ~25% of a core with p95 ≤ 10 ms at 2 windows, and no frames over 25 ms at 4 windows. That could come from a One release that makes text relayout incremental, or from us drawing the dense grids (watchlist, chain, T&S) in `UI.Canvas`. The Canvas route is the cheapest experiment to try next, and it would also help on iPhone. It is untested here.
2. **Runtime bugs.** The bugs listed under "One 3.18 issues found" are fixed, or confirmed by the One team as intended with documented patterns.
3. **Release pipeline.** A notarized, stapled, Sparkle-updating release runs in CI. Every piece exists; it has not been run end to end (see Packaging).

Until then, keep the panel logic, the quote store, `packages/core` and `@tasty-desk/charts` framework-agnostic so they move to One later without rewrites. The iPhone Duo app should be One from day one.

## Benchmark

Median of 3 runs per app. Runs alternate (Electron, One, Electron, …) after one discarded priming launch each. Each run is 20 s of sampling after a 5 s warmup. CPU is in % of ONE core, lower is better.

| Metric | Electron 45 | One 3.18 | |
|---|---:|---:|---|
| Total CPU, whole app | **41.0%** | 44.3% | Electron: main 2.3, renderers 27.7 (two), GPU 11.0 |
| Busiest process CPU | **15.8%** (a renderer) | 44.3% (the only process) | One's number is its UI thread plus in-process compositing |
| Physical footprint (`footprint`) | 874 MB | **406 MB** | 5 processes vs 1 |
| RSS | 850 MB | **310 MB** | |
| Frame rate (rAF) | **120.0 fps** | 109.0 fps | 120 Hz display |
| Frame interval p50 / p95 / p99 | **8.3 / 9.3 / 9.3 ms** | 8.3 / 16.8 / 24.8 ms | 0.5 ms histogram buckets |
| Frames > 25 ms per 20 s | **0** | 6 | |
| Launch → both windows on screen | 517 ms | **372 ms** | measured externally (CGWindowList) |
| Launch → first content frame | 470 ms | **309 ms** | Electron: later FCP of its two windows. One: both desks mounted + 2 frames |
| Load: events/s, subscriptions | 6,723 / 1,436 | 6,758 / 1,429 | |

Cross-check: the Electron bench's own numbers for the same runs (`app.getAppMetrics`) are 39.4 / 41.4 / 43.0% total CPU, 15.2–16.6% busiest renderer, 851–862 MB, 120 fps and 0 long tasks. They agree with the external sampler.

Raw data: [docs/bench/one-vs-electron-final.json](docs/bench/one-vs-electron-final.json) (every run and every 1 s sample) and [docs/bench/ablations.json](docs/bench/ablations.json). A first full pass before the docking fixes gave the same picture: Electron 40.2% / 15.0% / 803 MB / 120 fps / p95 9.3 ms, One 44.3% / 44.3% / 405 MB / 110.8 fps / p95 16.8 ms.

### Methodology

- **Workload.** Both apps run the Electron bench's layout: every panel in its own column, all visible.
  - Window 1: a 150-symbol watchlist, the SPY chain, a SPY 1m chart and SPY T&S.
  - Window 2: the QQQ chain, a QQQ 5m chart, positions, orders and the ticket.
  - **Chain size.** The Electron bench asks for ±40 strikes, but its simulator lists 61 strikes per expiry (`src/main/mock/transport.ts`), so Electron renders 61. One uses the same 61-strike grid at the same 5-point step. A One run with 81 strikes (`TD_CHAIN_HALF=40`, 8.3k events/s) measured the same 43% CPU, because the visible rows are the same.
- **Feed.** I copied the Electron simulator's model (`lib/market.ts`).
  - A 100 ms tick. At rate 10 (the `pnpm bench` default) each subscribed symbol updates every tick.
  - Each update is a Quote. 40% also carry a Trade (and a T&S print for SPY), and options carry Greeks 50% of the time. Candles update when their underlying moves.
  - Both apps subscribe every row and render only the visible rows.
  - Both coalesce UI notifications to 50 ms, as the Electron renderer store does.
  - Result: 6.7k events/s and 3.9k row patches/s in both apps.
- **What the CPU numbers include.**
  - **One:** the generator runs on One's JS thread and is counted. It costs about 1–2 ms of JS per second (`genMsPerSec`), roughly 0.2% of a core.
  - **Electron:** the simulator, WebSocket, DXLink parsing and IPC run in its main process and are counted (main is 2.3% in total).
  - Window 2 in One renders slightly more than Electron's: working orders rows, a live ticket, and EMA and VWAP on the charts. Electron's bench shows an empty Orders panel and ticket, and its lightweight-charts panels have no indicators.
- **CPU.**
  - Sampled with `ps` once per second over the app's whole process tree, as CPU-time deltas.
  - Chromium process roles come from each process's `--type=` switch.
  - "Busiest process" is the process with the highest mean over the window.
- **Memory.** Physical footprint is from `footprint` (what Activity Monitor shows) at mid-run and at the end; RSS is from `ps` every second.
- **Frame pacing.**
  - Both apps use the same `requestAnimationFrame`-interval histogram. One runs it in-app (`lib/perf.ts`); for Electron, the harness injects it into each window over CDP (`--remote-debugging-port`).
  - One drives all windows from one JS thread and one frame clock, so its number covers the whole app. Electron's is the worse of its two windows.
  - `One.Profiler` is a no-op on macOS, so this probe is the best frame signal available.
- **Machine.** Apple M5 Pro, 18 cores, 48 GB, macOS 27.0.1, a 120 Hz built-in display (windows capped at 1512×851 pt).
  - Other apps kept running (editor, browser, chat apps). Load average was 2.2–4.0. The heaviest background processes were WindowServer (8–47%) and a browser renderer (up to 38%) during the last runs.
  - Alternating the two apps spreads that drift evenly. Run-to-run spread was ±2 points of CPU for both apps.
  - A stale One instance from manual testing ran during my first attempt. The harness now refuses to start while another instance is running.
- **Harness.** [scripts/bench.mjs](scripts/bench.mjs). It launches both apps directly, with a fresh Electron profile per run, and writes `bench-results/one-vs-electron-*.json` next to the Electron bench's own JSON.

### Where One's CPU goes

**Native profile.** A `sample` of the main thread under the full workload, five seconds:

- The thread is idle about 49% of the time.
- Of the busy time:
  - About 45% is One's layout: `peach_core_impl::relayout` → block/flex → `CTTypesetterCreateWithAttributedString` for the changed text.
  - About 18% is JS (React and the store).
  - The rest is frame, mount and Core Animation commit work.
- Relayout walks from the roots each frame. Its cost follows tree size more than the number of changed cells.

**Ablations.** One app only, 20 s each, on the same harness:

| Variant | CPU | Footprint | fps | p95 | >25 ms |
|---|---:|---:|---:|---:|---:|
| Final config (fixed-height windowed lists) | 44.3% | 406 MB | 109 | 16.8 | 6 |
| `UI.VirtualList` for watchlist/chains | 72.5% | 450 MB | 73 | 58.3 | 138 |
| Text cells bound to `one/values` (no React render per tick) | 46.4% | 394 MB | 105 | 16.8 | 17 |
| Updates paced over frames (≤80 symbols per frame) | 44.2% | 398 MB | 101 | 16.8 | 1 |
| No charts | 36.6% | 156 MB | 109 | 16.8 | 1 |
| No list rows | 20.2% | 320 MB | 121 | 8.3 | 0 |
| Feed off (static desk) | 3.1% | 324 MB | 120 | 8.3 | 0 |
| 4 windows (desks 1 + 2, twice) | 77.3% | 570 MB | 80 | 33.3 | 137 |

What the ablations show:

- **Streaming table rows** cost about 25 points.
- **`UI.VirtualList`** adds another ~28 points and the 58 ms stalls. It measures rows and re-measures them when their data changes. The final build uses a fixed-row-height windowed list ([components/FixedList.tsx](components/FixedList.tsx)), the same technique as the Electron panels.
- **Charts:**
  - **CPU:** the two charts cost about 8 points.
  - **Memory:** about 250 MB of the 406 MB footprint is the two charts. Only ~20 MB of that is the paragraph cache (cache 600 → 80 saves 21 MB). Most of the rest is probably Skia's GPU resource cache, which is not under app control.

## What was built (`spikes/one-desktop/`)

| Part | Files | Notes |
|---|---|---|
| Synthetic market | `lib/market.ts` | Deterministic (mulberry32). Equities, Black-Scholes options with Δ/IV/OI, candle history plus a streaming last bar, T&S prints. Ref-counted subscriptions and 50 ms coalesced notifications. |
| Panels | `components/panels/*` | Watchlist (windowed, cell flash), option chain (windowed, ATM line, ITM shading; OI/IV hide below 380 px through a native CSS container query), chart, T&S, positions, orders, ticket (live quote, editable fields). |
| Chart | `components/panels/Chart.tsx` | `@tasty-desk/charts` imported from source. `ChartEngine` + `SkiaChartSurface` on `UI.Canvas`, with candles, EMA 21, session VWAP, volume, a position line, last price + countdown, and `chartGesturePlan` on `useGesture`. |
| Docking | `lib/dock.ts`, `components/Dock.tsx` | Split tree with draggable sashes and tab groups. Drag a tab onto a group's center to stack it or onto an edge to split. Drag it out of the window, or press ⧉, to pop it into a new window. Closing a pop-out docks its panels back into window 1. One shared layout store for all windows. |
| Shell | `routes/_desktop.ts`, `routes/_commands.ts`, `components/Desk.tsx` | Three window kinds (`main`, `desk/[desk]`, `panel/[desk]`). A native menu bar with Panels (⌘1–⌘7) and Layout (⌘⇧P pop out, ⌘N new desk, ⌘S save layout, ⌘K focus symbol). Dark appearance, unique window titles. |
| Window placement | `lib/placement.macos.ts` | Lists displays and reads and sets window frames through `one/macos/AppKit` (`NSScreen.screens`, `NSWindow.setFrame`). A key for each monitor arrangement is used to save layouts. |
| Bench and tools | `scripts/bench.mjs`, `scripts/screenshots.mjs`, `scripts/winlist.swift`, `scripts/input.swift`, `lib/perf.ts`, `lib/flags.ts` | The harness, screenshots, a window lister and a synthetic input driver. `TD_*` environment switches drive the ablations. |

Checked by hand with synthetic input (`scripts/input.swift`, System Events):

- **Works:** ⌘1/⌘2 and menu clicks add panels; the menu bar lists Apple, app, Edit, View, Panels, Layout, Window and Help; typing into inputs; dragging the sash resizes, and the container query reacts; a tab drop stacks it; a drag out of the window opens a pop-out; closing the pop-out docks the panel back; a mouse drag on the chart pans it; `placeWindow` moves window 2 to the exact requested frame.
- **Not observed:** the hover crosshair did not appear on synthetic mouse-move.
- **Not tested:** dropping onto an edge to split (it uses the same code path), trackpad scroll and pinch on the chart, ⌘K.

`one check` reports 0 errors and 0 warnings.

## Feature / gap matrix for replacing Electron

| Area | One 3.18 provides | Built here | Missing / risk |
|---|---|---|---|
| **Docking** (TWS-style) | Nothing comparable. `snap` docks an owned window below its owner. | A split/tab dock, in-window drag to re-dock, drag-out to a new window, pop-out and dock-back (~575 lines of TS plus ~100 of CSS). | Production parity with dockview needs: dragging a tab *between* windows (pointer events stay in their window; feasible with global coordinates plus the AppKit window frames), placing a pop-out where it was dropped, keyboard docking, layout persistence and a11y roles. Two runtime bugs had to be worked around (see below). |
| **Multi-window** | `defineDesktop` window kinds, `openWindow(kind, params, {owner, presentation})`, `useWindows`, `useWindow` (`setSize`, `setMode`, `setTitle`, `setAppearance`, `onCloseRequest`, `focus`). All windows share one JS context, so moving a panel is a plain object edit. | Two desks plus pop-outs, verified. | The one thread renders every window (see the 4-window result). |
| **Multi-display, layouts per monitor arrangement** | `WindowState` exposes `position` and `display`, read-only. `one/desktop` has no move, no "open on display X" and no display list. `restore` persists size only. | `listScreens`, `placeWindow`, `windowFrames` and `arrangementKey` through the generated AppKit SDK. Moving a window works. | Only one display was available, so placement across displays is untested. Saving and restoring per arrangement is ~1 week on top of the AppKit calls. The Electron app already has this feature. |
| **Menus, shortcuts** | `defineCommands` plus `useCommand` (per-window scope), `useCommandShortcut`, role commands (copy, paste, …). Native NSMenu. | Panels and Layout menus, ⌘ shortcuts, verified. | The menu must be exported as `menu` from `_commands.ts`. A `menu` in `_desktop.ts` type-checks but crashes at launch ("Unknown menu command"). This is undocumented. |
| **Dense tables** | CSS with `tabular-nums`, container queries, `:hover`, and `UI.VirtualList`. | `FixedList` windowing, imperative className flashes. | `UI.VirtualList` is not viable for rows that update 10×/s. The text relayout cost sets the CPU floor (see the benchmark). `text-transform` is not applied to `<input>` values. |
| **Chart (Skia adapter)** | `UI.Canvas` plus `UI.Drawing` (Skia, pictures replayed on the GPU). | It runs. Found and fixed: `beginFrame()` recorded a `clear()` into every layer Picture, and replaying the overlay picture wiped the other layers. `SkiaPainter` now takes `clearOnBegin` and the surface passes `false`; the test asserts no clears inside pictures. Drag-pan works. | Hover crosshair not observed on synthetic mouse-move; trackpad wheel scroll not mapped (known); ~120 MB of footprint per chart; not yet run on iOS. |
| **Text input / focus** | `<input>` maps to a native text field with the `:focus` style; `UI.Focus` scopes; commands. | Symbol and quantity fields, typing verified. | Nothing blocking was found. Tab order and focus scopes across docked panels are untested. |
| **Accessibility** | Content maps to AppKit AX: `AXTextField`, `AXStaticText`, `AXButton`, `AXScrollArea` (verified through System Events). `UI.*` overlays are native. | — | Dock tabs come through as static text. Whether ARIA `role="tab"` maps is unverified. The chart is a canvas with no AX content, the same as the Electron chart. |
| **Packaging / signing / notarization** | `one build --target macos` takes 6 s and produces a 92 MB app (arm64 only, macOS 26+). `--signing-identity` signs with hardened runtime and a secure timestamp. `--entitlements`, `--provisioning-profile`, `--version`, `--build-number`, `--update-feed`, `--package-only` (stops after a signed DMG). | A local Developer ID signed build: `codesign --verify --deep --strict` passes, Gatekeeper reports "Unnotarized Developer ID", and the app runs under hardened runtime with no entitlements. | **Notarization is not documented** and was not run (it means an upload to Apple). `scripts/release-mac.sh`'s `notarytool`/`stapler` steps should apply to the `.app` and DMG. Release mode refuses to run without an update feed (`TypeError: Invalid URL`) and without Sparkle (`set ONE_SPARKLE_DIR and ONE_SPARKLE_PUBLIC_KEY`). **No x64 (Intel) build**, while the Electron releases ship arm64 and x64. The minimum is macOS 26. |
| **Auto-update** | Sparkle with an `appcast.xml` feed (`--update-feed`; you supply the Sparkle build and EdDSA key). `One.Updates` (OTA JS) is disabled on macOS. | — | Needs a Sparkle setup and an appcast host. This is on par with electron-updater, not ahead of it. |
| **Profiling** | `One.Profiler` is a no-op on macOS. | rAF probe plus macOS `sample`. | Perf work on the desktop runs blind compared with Chrome DevTools in Electron. |
| **Background work** | `'use background'` workers (up to 2 native JS workers). | — | They suit request/response jobs. The feed and the store must still deliver into the main thread. |

### One 3.18 issues found

Each issue had a workaround in this spike.

1. **A store notification inside a pointer handler ends the handler.**
   - In `onPointerUp`, calling a `useSyncExternalStore` subscriber that re-renders synchronously stops the handler at that statement. The rest never runs and no exception is raised; `try`/`catch` sees nothing.
   - This made tab drops silently do nothing.
   - Workaround: run each store update in its own `setTimeout` task ([components/Dock.tsx](components/Dock.tsx)).
2. **`releasePointerCapture` aborts a handler.**
   - In `onPointerUp`, both `releasePointerCapture` and `e.currentTarget.releasePointerCapture` end the handler, also without an exception.
   - Workaround: don't call it; capture ends on pointerup anyway.
3. **Render-time reads of mutable module state are reused.**
   - A hook that subscribed to a version counter and then returned `desks.get(id)` kept returning the first tree for the same `id`. The AOT bundle includes `react/compiler-runtime`.
   - Fixed by making the immutable tree itself the `useSyncExternalStore` snapshot. This is the right pattern anyway, but it is a trap when porting existing React code that reads module state.
4. **`UI.VirtualList` is a poor fit for streaming tables.** With live rows it costs about +28 points of CPU and 58 ms stalls compared with simple windowing.
5. **Menus in `_desktop.ts` crash at launch.** A `menu` in `_desktop.ts` crashes with "Unknown menu command"; it must be exported from `_commands.ts`.
6. **`one check` scans build output.** It type-checks every file under the project, including a `--outdir` inside it (8,383 errors from a build folder). Build to the default `.one/native/`.
7. **Dependencies come from the parent repo.** The native build resolved `react` 19.3.1 from the parent repo's `node_modules`, the Electron app's install. In the coming pnpm workspace, the React version must be pinned for One deliberately.

## Visual comparison

| Electron (bench windows) | One (same workload) |
|---|---|
| ![](docs/electron-window-1.png) | ![](docs/one-window-1.png) |
| ![](docs/electron-window-2.png) | ![](docs/one-window-2.png) |

Docking demo (`TD_DEMO=dock`): nested splits, a Chart/Chain tab group, Positions/Orders tabs, and Orders popped out into its own window.

![](docs/one-docking.png) ![](docs/one-popout.png)

Notes:

- **Same visual language.** The tokens are copied from `styles.css`: graphite background, one amber accent, green and red only for direction, square corners, uppercase micro-labels and tabular numbers. Native CSS reproduced all of it, including CSS variables, container queries, `:hover` and `:focus`. Text renders through CoreText, so glyphs match native AppKit text.
- **Title bar.** One uses the standard macOS title bar with the account strip below it, which costs about 28 pt of height. Electron puts the strip in a hidden-inset title bar. `titleBar: 'unifiedCompact'` or `'content'` should get close; not tried.
- **Chart.** The One chart is the new `@tasty-desk/charts` engine, with EMA, VWAP, a position label and a countdown. Electron still uses lightweight-charts (candles and volume only). So the charts differ by design, not because of the framework.
- **Where One is rougher.**
  - The chain packs 11 columns at the 300–380 px column width the bench forces; it drops to 5 below 380 px.
  - Long instrument names in narrow ticket cells clip.
  - The dock chrome is simpler than dockview's: no "+" menu, no active-group highlight.

None of these is a One limitation; they are prototype polish.

## Sharing UI code with the iPhone Duo app

- **Shares as-is:**
  - The market/quote store, formatting and `FixedList`.
  - Every panel body (plain elements and CSS, no DOM APIs).
  - `@tasty-desk/charts` with its Skia surface and gesture plan.
  - The dock *model* (`lib/dock.ts`, as a layout description).
  - Together that is about 70% of the spike's UI code. One type-checks these files against every target (`one check` passes for all).
- **Desktop-only:**
  - `_desktop.ts` windows, pop-outs, `placement.macos.ts`, and the drag/sash interaction of the dock.
  - On the phone, the same layout tree maps onto `useSizeClass`: compact gets a tab bar of panels; regular, and the unfolded Duo, gets two panes.
  - `useHinge`, `useWindowSegments` and `UI.ReservedRegions.Provider` from `.one/docs/native/adaptive-layout.md` give the fold as a `division`. A two-segment split puts, for example, the chain on one half and the chart and ticket on the other.
  - `CHAIN` column hiding already works through a container query, so narrow panes on the phone come for free.
- **Not shared with today's Electron renderer.** It uses React DOM APIs (`classList`, `document`, `PerformanceObserver`), dockview and lightweight-charts, so its ~3.2k lines of TSX would need porting either way.
- **One untested option:** One's web target renders the same components to the DOM. In principle the One panels could run inside Electron's renderer too, so desktop (Electron) and iPhone (One native) would share panel code without the desktop moving to One-native. Worth a short spike before committing to two UI codebases.

## Estimate for a full migration to One desktop

This assumes the central-server architecture, where the desktop is a thin client and the tastytrade, DXLink and MCP logic moves to the server.

| Work | Estimate |
|---|---|
| Port panels from React DOM to One's portable subset, wire the chart engine, ticket flows (orders, spreads, brackets), link colors | 3–4 weeks |
| Production docking: cross-window drag, drop placement, persistence per monitor arrangement through the AppKit SDK, keyboard, a11y roles | 3 weeks |
| Grids drawn in `UI.Canvas` (watchlist, chain, T&S) if One's text relayout does not improve; likely needed to reach the performance gate | 2–3 weeks |
| Thin client: server WebSocket client, `One.SecureStore` for the server token, reconnect, read-only mode | 1–2 weeks (shared with iPhone) |
| Release: Sparkle appcast, notarize and staple in CI, arm64-only decision | 3–5 days |
| Tests: Playwright e2e → `one test --target macos`, port the bench | 1–2 weeks |
| **Total** | **~11–15 engineer-weeks**, plus waiting on upstream One fixes (issues 1–4). The performance gate may not be reachable without them. |

## Reproduce

Needs the One CLI 3.18.0 (it pins its native runtime; the spike has no npm dependencies of its own). React resolves from the repo root's `node_modules` (19.3.1, see issue 7).

```bash
cd spikes/one-desktop
one check                                   # 0 errors, 0 warnings
one build --target macos                    # → .one/native/macos/one-desktop.app
node scripts/bench.mjs --runs 3 --label final        # builds both apps, alternates runs
node scripts/bench.mjs --apps one --runs 1 --no-build --env TD_LIST=virtual   # an ablation
node scripts/screenshots.mjs               # docs/one-*.png (needs Screen Recording permission)
TD_DEMO=dock .one/native/macos/one-desktop.app/Contents/MacOS/One             # docking demo
```

The Electron app must be built and installed at the repo root (`pnpm install`; `scripts/bench.mjs` runs `electron-vite build` unless `--no-build`). Runtime switches live in `lib/flags.ts`: `TD_LIST`, `TD_BOUND`, `TD_FLUSH`, `TD_NO_CHART`, `TD_NO_LISTS`, `TD_RATE`, `TD_CHAIN_HALF`, `TD_EXTRA_WINDOWS`, `TD_PLACE`, `TD_DEMO`.

# Tasty Desk for iPhone

A thin client of your Tasty Desk server (`tdsrv`), built with [One](https://onestack.dev) 3.18 and laid out for the **iPhone Duo**. It also works on any iPhone and on iPad. It holds no brokerage secrets: you pair it once with your server, and Face ID or Touch ID confirms every order.

| Outer screen | Unfolded flat: the desk | Half open: split across the fold |
|---|---|---|
| <img src="docs/screenshots/outer-watchlist.png" width="220"> | <img src="docs/screenshots/inner-desk.png" width="420"> | <img src="docs/screenshots/half-open-split.png" width="420"> |
| <img src="docs/screenshots/outer-chart.png" width="220"> | <img src="docs/screenshots/inner-desk-chain.png" width="420"> | <img src="docs/screenshots/outer-account.png" width="220"> |

The screenshots are from the iPhone Duo simulator, connected to `tdsrv start --simulator`. The data is synthetic.

## What it does

- **Watchlists.** Synced through the server, so every device sees the same lists. Live rows flash on change and show an intraday sparkline. Search suggests symbols as you type; you can add, remove (swipe or EDIT) and reorder.
- **Chart.** The Tasty Desk chart engine on Skia:
  - pinch, pan, and long-press for the crosshair; full screen;
  - intervals 1m to 1M, seven series types, 18 indicators;
  - 17 drawing tools with touch handles, synced per symbol through the server;
  - position and working-order lines; drag an order line to change its price, confirmed with Face ID or Touch ID;
  - quote stats underneath.
- **Option chain.** An expirations strip and strikes around the money, with delta and IV when there is room.
  - Tap a bid to sell or an ask to buy. MULTI-LEG appends legs.
  - One-tap builders: calls, puts, debit and credit verticals, straddles, strangles, iron condors.
  - A **risk graph** for the staged trade: P/L at the first expiration and today (Black-Scholes with each leg's live IV), with breakevens and max profit/loss.
- **Ticket.** Stocks, options (up to 4 legs) and futures:
  - order types LMT, MKT, STP and STP LMT;
  - time in force DAY, GTC, EXT, GTC EXT and GTD;
  - OTOCO brackets.
  - It is always reviewed (dry run) first, showing the BP effect, fees and warnings.
  - The send button spells out the exact order, for example `BUY 1 AAPL · LMT 277.95 · DAY · LIVE`, and needs Face ID / Touch ID.
  - When trading is off, the ticket says why: read-only, a missing permission, or the trade key.
- **Positions and orders.**
  - Positions are grouped by underlying, with day and open P/L, delta and theta.
  - Working orders can be cancelled (swipe) or repriced, both with Face ID / Touch ID. Filled and closed orders from today are listed below.
  - The account line shows NET LIQ, DAY P/L and BP.
- **Agent approvals.** MCP order requests from the server appear as a sheet. Approving needs Face ID / Touch ID; rejecting doesn't.
- **Settings.**
  - Server: address, connection state and read-only, which any device can turn on and only an admin can turn off.
  - This device: name, permissions and trade key.
  - Lock on open, and lock after idle (1, 5, 15 or 60 minutes, or never; default 5).
  - Appearance, haptics, chain width and table renderer.
  - Diagnostics (startup times), about and credits, unpair.

## Layouts (iPhone Duo)

`lib/layout.ts` picks the layout from the size class, the hinge, the window segments and the reserved regions. Each pose was measured on the Duo simulator:

| Pose | Window | Layout |
|---|---|---|
| Closed (outer screen) | 466×678 pt, compact; status/camera island 84×174 pt at the top right | Tab bar: Watch · Chart · Chain · Trade · Account. The header is at least as tall as the island and padded away from it. |
| Open flat (inner screen) | 951×669 pt, regular; camera 84×124 pt at the top right | The desk: watchlist, chart, and ticket/chain/positions/orders, with two draggable splits. The side panel's head is sized around the camera. |
| Half open (book) | Two 455.5 pt segments around a 40 pt fold | Chart on one side; trading and the account on the other. Nothing sits under the fold. |
| Half open, rotated (tabletop) | Segments stacked | Chart above the fold, ticket and chain below. |
| iPhone 18 Pro | Compact | Tab bar |
| iPad | Regular | The desk (2 or 3 columns by width) |

Every layout reads the same stores (symbol, staged order, chart and lists). Unfolding swaps the arrangement and keeps the state, which the layout test checks.

## Security model (client side)

- **Device key.** A P-256 key in the **Secure Enclave** (`native/DeskKeys`, Swift). It signs the server's per-connection challenge without a prompt, and is usable after the first unlock so the app reconnects instantly. Pairing sends only its public key.
- **Trade key.** A second Secure Enclave key, created with `kSecAccessControlBiometryCurrentSet`. Every signature with it shows the Face ID / Touch ID prompt, and it is destroyed when biometrics are re-enrolled or the passcode is removed.
  - The app registers it once with the server, right after pairing (one prompt).
  - From then on the **server** refuses every order action from this device unless that key signed the exact request (PROTOCOL.md §2a). A bug in the app's JavaScript cannot trade without your face or finger.
  - If the key is lost, an admin runs `tdsrv devices trade-key-reset <id>`.
- **No password, ever.**
  - Face ID / Touch ID unlocks on open and after the idle timeout.
  - The app stays paired until you unpair it or the server revokes it; a revoked device is told so and stops.
- **Launch cache.** The cache of quotes, account and lists sits in the app's sandbox (One.Storage) so the first frame has content. Keys live only in the Secure Enclave and keychain.
- **Order calls.** They all go through `lib/orders.ts` and the ticket state machine (`lib/ticketMachine.ts`): editing → reviewing → reviewed (a frozen copy of the request) → sending → result.
  - Any edit drops the review.
  - Only a passing review can be sent, and only once.
  - The frozen request is what goes out.
  - If the connection drops mid-send, the outcome is reported as unknown and never retried.
- **Not supported yet:** servers with **self-signed certificates** (pinned fingerprint in the pairing link). The system WebSocket cannot pin a certificate. Use a CA certificate (`tailscale cert`, Let's Encrypt) or the tailnet / LAN address over HTTP (allowed by `NSAllowsLocalNetworking`). The app refuses such a link with that explanation. The fix is a small URLSession WebSocket module in Swift.

## Develop

The app is a workspace package (`@tasty-desk/mobile`): `pnpm install` links `@tasty-desk/core`, `protocol` and `charts` into `node_modules`, and One builds them from source. One's own tooling is the standalone CLI (`~/.local/bin/one`, 3.18.0); it needs no npm dependencies.

```bash
pnpm install                                   # from the repo root
cd apps/mobile
one check                                      # types, JSX, CSS for every platform
one build --target ios-simulator               # → .one/native/ios-simulator/Tasty Desk.app
xcrun simctl install <udid> ".one/native/ios-simulator/Tasty Desk.app"
```

To pair with a local simulator server:

```bash
pnpm server init --env simulator --config /tmp/tdsrv --yes
pnpm server start --simulator --config /tmp/tdsrv &
pnpm server pair --config /tmp/tdsrv --permissions read,preview,trade,modify
# open the printed tastydesk://pair?... link on the simulator (it pairs at once),
# or paste it into the pairing screen
```

On the simulator: enrol Touch ID / Face ID under Features › Touch ID / Face ID › Enrolled, or with `xcrun simctl spawn <udid> notifyutil -p com.apple.BiometricKit.enrollmentChanged`. Answer a prompt with Features › Matching Touch, or `notifyutil -p com.apple.BiometricKit_Sim.fingerTouch.match`.

Pure logic has unit tests in the repo's vitest run (`unit/`): the ticket, the ticket state machine, Black-Scholes and the risk curves, the Duo layouts, formatting.

## Tests on the iOS Simulator (`one test`)

The suites in `tests/*.one.test.ts` drive the real app against a real `tdsrv --simulator`. Each file starts its own server on a random port (`tests/support/server.ts`).

| Suite | What it checks |
|---|---|
| `pairing` | A wrong code is refused. A pairing link pairs the device (Secure Enclave key), turns on the trade key and goes live. The server lists the device with the right permissions and a trade key. |
| `lock` | A failed biometric check keeps the cover up, and no password field ever appears; a passing check unlocks. |
| `watchlist` | Prices stream and change. Search suggests JPM; picking it selects it, adds it to the list and goes live. |
| `ticket` | Review first, then the exact send text. An edit drops the review. The send is confirmed with the trade key (the server audit says so), and there is exactly one submit. |
| `ticket` (read-only) | Read-only disables sending and says why; review still works; no order reaches the server. |
| `chain` | A one-tap vertical stages two legs, the risk graph shows breakeven and max profit, and the ticket shows the VERTICAL. |
| `layout` | Closed → tabs; flat → 3-pane desk; book → split row; tabletop → split column; iPhone → tabs. The staged order survives every change. |

**Run them with a test build.** A release-mode build cannot be driven: the runner needs One's diagnostics, and `TD_TEST_HOOKS=1` also compiles in the fixtures and the biometric stub.

```bash
cd apps/mobile
TD_TEST_HOOKS=1 one build --target ios-simulator       # diagnostics + /fixture route + biometric stub
one test --target ios --device <iPhone simulator udid> \
  --app ".one/native/ios-simulator/Tasty Desk.app" --scheme tastydesk
```

Result on the iPhone 18 Pro simulator (iOS 27.2): **7 of 7 pass** (about 35 s).

Things to know:

- **`--scheme tastydesk` is required.** Tests open fixture deep links (`/fixture?reset=1&pair=…`).
- **The release build has no hooks.** `TD_TEST_HOOKS=1` defines `__TD_TEST_HOOKS__`, which turns on the `/fixture` and `/bench` routes, the stubbed biometrics and a non-biometric trade key. Without it, those branches are constant-false.
- **The iPhone Duo simulator cannot be driven by One 3.18's test runner.** Every touch ends with "The iOS test app did not acknowledge settle", even for the stock `one create` app's test, which passes on the iPhone 18 Pro simulator. So:
  - The suites run on an iPhone simulator and force the Duo's measured window shapes (`pose=closed|flat|book|tabletop`, `lib/testing.ts`).
  - The real fold was checked on the Duo simulator with `agent-device fold closed|open|half-open` (the screenshots above).
- **Streaming canvases never settle.** The runner waits for the app to settle after each touch, so tests pass `canvas=0` to swap the chart and canvas grids for placeholders. The canvas renderers are covered by the benchmark and the screenshots.
- **The benchmark is opt-in:** `TD_BENCH=1 one test bench/grid.one.test.ts …`, or `scripts/bench-grid.sh`.

## Performance

See [docs/PERFORMANCE.md](docs/PERFORMANCE.md):

- **Dense tables:** the Skia canvas grid holds 60/60 fps with zero long frames under streaming, where text rows drop about 5% of frames. It is the default.
- **Startup:** the app's own share is about 190 ms to cached content and about 250 ms to live. One's runtime takes 1.3–1.7 s before JavaScript on the simulator, which puts cold start over budget there; needs measuring on a device.
- **Resume:** live again in 12–26 ms.

## Release (TestFlight)

`one.config.ts` sets:

- the name Tasty Desk, bundle id `dev.wynn.tastydesk` and team `G6U9X94K54`;
- version 0.1.0, iOS 18+, iPhone and iPad, every orientation, dark by default;
- the icon from `assets/icon.png` (1024 px, full bleed, opaque; made from `assets/icon-ios.svg`) and a launch-screen mark;
- the Face ID, camera and local-network usage strings;
- `ITSAppUsesNonExemptEncryption = false`;
- no push entitlement.

Checked here:

```bash
cd apps/mobile
one release ios --build-number 1 --archive-only --out /tmp/td-release
# → /tmp/td-release/stage-*/TastyDesk.xcarchive  (arm64, dev.wynn.tastydesk 0.1.0 (1), team G6U9X94K54)
```

The archive builds. On this Mac it is only **ad-hoc signed**: the keychain has a *Developer ID Application* certificate, which cannot sign iOS apps, and there are no iOS provisioning profiles.

To export and upload, the lead needs:

1. **An Apple Distribution certificate** for team G6U9X94K54 in the login keychain (Xcode › Settings › Accounts › Manage Certificates › +).
2. **The App ID `dev.wynn.tastydesk`** registered in the developer portal. No extra capabilities are needed: Face ID, the keychain and the Secure Enclave need no entitlement.
3. **An App Store provisioning profile** for that App ID, installed in `~/Library/MobileDevice/Provisioning Profiles` (or download it with Xcode).
4. **An App Store Connect app record** for `dev.wynn.tastydesk`, named Tasty Desk.
5. **An App Store Connect API key** (role App Manager or Admin) for export and upload:

   ```bash
   export APPLE_API_KEY_FILE=/path/AuthKey_XXXX.p8 APPLE_API_KEY=XXXX APPLE_API_ISSUER=<issuer uuid>
   cd apps/mobile
   one release ios --build-number <n> --upload       # internal TestFlight only, unless --app-store
   ```

   `--export-only` stops before the upload, to inspect the `.ipa` first. Each upload needs a new `--build-number`.

**Before submitting:**

- **Do not build with `TD_TEST_HOOKS=1`.**
- Export compliance: no non-exempt encryption (TLS and system crypto only).
- The App Privacy answers: no data is collected by the developer. Everything goes to your own server.

## Not done yet

- **Self-signed certificate pinning.** Needs a Swift URLSession WebSocket module; see the security model above.
- **Price alerts on the chart.** The engine draws them, but the server has no alerts API yet.
- **Drag-to-reorder in the watchlist.** Use EDIT and the ▲/▼ buttons.
- **Live QR scanning on a device is untested.** The simulator has no camera; VisionKit's scanner is guarded off there. The deep-link path (scan with the Camera app, which opens `tastydesk://pair`) was tested.
- **Hardware numbers.** Startup, CPU and 120 Hz pacing were measured on the simulator only (docs/PERFORMANCE.md).
- **Initial scroll of the canvas chain.** It should start at the money; the canvas grid's `scrollTo` does not take effect yet, so the chain opens at the lowest strike shown.
- **Second open() in a test.** The iOS runner allows one `open()` per test, so later fixture changes go through a hidden control in test builds (`FixtureControl` in `app/App.tsx`).

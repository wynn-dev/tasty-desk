<img src="assets/icon.svg" width="64" height="64" alt="">

# Tasty Desk

A fast, multi-monitor trading desktop for [tastytrade](https://tastytrade.com), built with Electron.
You can trade stocks, ETFs, options (single-leg and spreads) and futures. It has live quotes, charts, option chains with Greeks, time & sales, positions and orders. It is meant for personal use with your own account.

## Install

Download the latest **edge** build (rebuilt on every push to `main`) from [Releases](../../releases/tag/edge): the `.dmg` for your Mac (`arm64` = Apple Silicon, `x64` = Intel).

The app is not notarized by Apple (it has an ad-hoc signature only), so macOS quarantines it after download. Either right-click the app → **Open** the first time, or run:

```bash
xattr -dr com.apple.quarantine "/Applications/Tasty Desk.app"
```

## Develop

Uses [pnpm](https://pnpm.io) (`corepack enable` picks the pinned version).

```bash
pnpm install
pnpm dev            # hot-reload development
pnpm build && pnpm start
pnpm test           # unit + protocol integration tests
pnpm test:e2e       # end-to-end: drives the built app against the simulator (Playwright)
pnpm bench          # simulator load test (see below)
pnpm package        # unpacked .app in dist/
```

### Testing against a real account (read-only)

Two opt-in suites run against your own account. Put the client secret and refresh token in two separate files:

```bash
export TASTY_LIVE_SECRET_FILE=/path/to/secret TASTY_LIVE_REFRESH_FILE=/path/to/refresh
pnpm test:live       # API, streaming, symbols, chains, order dry-runs
pnpm test:e2e:live   # the full app, logged in through the Connection dialog
```

Neither suite can change your account. `test:live` only lets GET requests and order dry-runs through. `test:e2e:live` starts the app with `TASTY_FORCE_READONLY=1`, which makes the main process refuse every submit, replace and cancel, and the test only ever clicks **Review**. Set `TASTY_LIVE_ENV=sandbox` to use the sandbox instead.

The app starts in **Simulator** mode, a synthetic market that needs no account. To use your account, click the environment badge in the bottom-left corner, choose **Sandbox** or **Live**, and paste your OAuth credentials:

1. On my.tastytrade.com go to **Manage → My Profile → API → OAuth Applications**. Create an app with scopes `read` and `trade`, and save the client secret.
2. Click **Manage → Create Grant** to get a refresh token.

The secrets are encrypted with the macOS keychain (Electron `safeStorage`) and stay in the main process. The UI never sees them.

## Using it

- **Panels:** Watchlist, Chart, Option Chain, Order Ticket, Positions, Orders, Account, Time & Sales. Add panels from the **Panels** menu (⌘1–⌘8) or the `+` on any tab strip. Drag tabs to split or stack them.
- **Multi-monitor:** `⧉` moves a panel into its own window, which you can drag to any display. Window positions and dock layouts are saved **per monitor arrangement**. When you dock the laptop or plug in the same screens again, your layout comes back.
- **Link colors:** panels that share a color follow the same symbol. Click a watchlist row and the red chart, chain, ticket and T&S panels all switch to it.
- **Orders:**
  - Every order is dry-run first. The review shows the buying-power effect, fees and any warnings, and you then send it.
  - Option chains are part of the order flow. Click a bid to sell or an ask to buy, and the trade is staged in the ticket with the same color. Shift-click adds legs to build spreads.
  - Brackets are sent as OTOCO orders: an entry plus a take-profit/stop-loss OCO pair.
  - In the Orders panel, click a working order's price to change it.
  - Read-only mode blocks submitting, changing and cancelling orders; Review (dry-run) still works. Launching with `TASTY_FORCE_READONLY=1` makes it impossible to switch off.
- **Order safety:**
  - Each submission carries a unique `external-identifier`.
  - Order POSTs are never retried automatically.
  - If a submit times out or returns a 5xx, the app looks the order up before telling you anything.

## Architecture

```
main process
  api/http.ts         OAuth2 refresh-token flow, REST with safe retry rules
  api/tasty.ts        typed endpoints + JSON mappers
  stream/dxlink.ts    ONE shared DXLink socket (tastytrade allows 5 per user)
  stream/marketData.ts  refcounted subscriptions per window, merged snapshots,
                      batched patches flushed every ~33 ms
  stream/accountStreamer.ts  orders / positions / balances push
  windows.ts          window manager, layouts per display fingerprint
  mock/               simulator: REST emulation + DXLink/account protocol server
renderer (one per window)
  store/quotes.ts     per-symbol subscriptions; only changed rows re-render
  panels/*            dockview panels
```

## Benchmark

`pnpm bench -- --runs 3` opens a heavy two-window desk on the simulator:

- a 150-symbol watchlist
- two ±40-strike chains
- two live charts
- time & sales
- positions, orders and the ticket

It prints CPU as **% of one core** per process, plus memory. Lower is better. Results are also written to `bench-results/`.

## Known limitations

- No Level 2 / market depth: tastytrade's API does not provide it.
- Before 9:30 ET, a stock's **Last** is the previous regular-session close. tastytrade's stream has no extended-hours trade event (`TradeETH`), but bid/ask and charts are live in extended hours.
- Futures-option P&L uses the multiplier tastytrade reports on the position. That path was not checked against a real futures-option position yet.
- Builds are not notarized (see Install).

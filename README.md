<img src="assets/icon.svg" width="64" height="64" alt="">

# Tasty Desk

A fast, multi-monitor trading desktop for [tastytrade](https://tastytrade.com), built with Electron.
You can trade stocks, ETFs, options (single-leg and spreads) and futures. It has live quotes, charts, option chains with Greeks, time & sales, positions and orders. It is meant for personal use with your own account.

## Install

- **Notarized releases** (recommended): download the `.dmg` for your Mac from the latest versioned [release](../../releases) (`arm64` = Apple Silicon, `x64` = Intel). They are signed with a Developer ID and notarized by Apple, so they open without warnings.
- **Edge builds** are rebuilt on every push to `main` ([edge](../../releases/tag/edge)). They only have an ad-hoc signature, so macOS quarantines them after download: right-click → **Open** the first time, or run `xattr -dr com.apple.quarantine "/Applications/Tasty Desk.app"`.

Maintainers build a notarized release with `scripts/release-mac.sh` (Developer ID certificate in the keychain plus an App Store Connect API key; see the script header).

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

## Agent access (MCP)

Tasty Desk can run a local [MCP](https://modelcontextprotocol.io) server so AI agents on your Mac (Claude Code and others) can read market and account data. If you allow it, they can also trade. It is **off by default**.

**Turn it on:** click **Agents** in the status bar and tick **Allow agent access**. The server listens on `http://127.0.0.1:7457/mcp`; you can change the port. While it runs, the button shows **ON**. Click **Copy Claude Code command** and paste it into a terminal:

```bash
claude mcp add --transport http tasty-desk http://127.0.0.1:7457/mcp --header "Authorization: Bearer <token>"
```

The app makes the token and stores it encrypted, like your tastytrade credentials. The window only shows its last four characters. **Copy token** and **Copy Claude Code command** put the token on the clipboard. **Regenerate** stops the old token from working right away.

**Permissions** (each one is a separate switch):

| Permission | Tools | Default |
| --- | --- | --- |
| Market data | `search_symbols`, `get_quotes` (up to 50), `get_option_chain` | on |
| Account | `get_accounts`, `get_balances`, `get_positions` (with marks) | on |
| Orders | `get_orders` (working / today) | on |
| Preview orders | `preview_order` (dry run, nothing is sent) | on |
| Place orders | `place_order` (single, multi-leg, bracket) | **off** |
| Change and cancel | `cancel_order`, `replace_order` (price, type, time in force) | **off** |

Agents only see the tools you have switched on. Calls to any other tool are refused.

**Safety guards for agent orders.** You set these in the same dialog:

- **Approval:** each agent order, change and cancel opens a prompt in the app. It shows the side, quantity, symbol, type, price, time in force and environment. Nothing is sent until you click **Approve**. If you don't answer within 60 seconds, the action is rejected. This is on by default.
- **Max order value:** an order is refused if its value is above this amount ($1,000 by default). The value is the limit price × quantity × multiplier. Market orders use the current ask (buys) or bid (sells). If no price is available, the order is refused.
- **Instrument types:** agents can only trade the types you tick. Only equities are ticked by default.
- **Rate limit:** at most 10 orders, changes and cancels per minute.
- **Read-only:** read-only mode and `TASTY_FORCE_READONLY=1` block agents too.
- Agent orders use the same code path as the Order Ticket. Each order has a unique external identifier and is never retried.

All orders go to the account selected in the app.

**Security:**

- The server only listens on 127.0.0.1. It refuses requests whose `Host` is not `127.0.0.1` or `localhost`, and requests from a web page (`Origin`) on another site.
- Requests are limited to 256 KB.
- Every tool call is logged to `mcp-audit.jsonl` in the app data folder. The log records the time, tool, arguments and outcome, never the token. The last 20 entries are shown in the dialog.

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
  mcp/                local MCP server for agents: auth, tools, order guards, approvals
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

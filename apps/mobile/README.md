# Tasty Desk for iPhone

A thin client of your Tasty Desk server (`tdsrv`), built with [One](https://onestack.dev) 3.18 and laid out for the **iPhone Duo**. It also works on any iPhone and on iPad. It holds no brokerage secrets: you pair it once with your server, and Face ID or Touch ID confirms every order.

| Outer screen | Unfolded flat: the desk | Half open: split across the fold |
|---|---|---|
| <img src="docs/screenshots/outer-watchlist.png" width="220"> | <img src="docs/screenshots/inner-desk.png" width="420"> | <img src="docs/screenshots/half-open-split.png" width="420"> |
| <img src="docs/screenshots/outer-chart.png" width="220"> | <img src="docs/screenshots/inner-desk-chain.png" width="420"> | <img src="docs/screenshots/outer-account.png" width="220"> |
| <img src="docs/screenshots/outer-chain.png" width="220"> | <img src="docs/screenshots/inner-desk-surface.png" width="420"> | <img src="docs/screenshots/half-open-surface.png" width="420"> |

The screenshots are from the iPhone Duo simulator, connected to `tdsrv start --simulator`. The data is synthetic.

## What it does

- **Watchlists.** Synced through the server, so every device sees the same lists. Live rows flash on change and show an intraday sparkline, the rows on screen first. Search suggests symbols as you type. Swipe a row left to remove it, or tap EDIT and [drag a row by its handle](docs/screenshots/watchlist-reorder.png). EDIT also makes, renames and deletes lists. While the server is away the lists can't be changed, and the screen says so. VoiceOver offers Move up and Move down on each row. Drops use the Haptics setting.
- **Chart.** The Tasty Desk chart engine on Skia, under the system's bars and out to every edge, with volume behind the candles:
  - pinch, pan and double tap for full screen; intervals 1m to 1M, seven series types;
  - hold the chart for a price, and let go for what to do with it: a limit order on that side of the market (it opens the ticket, filled in), an alert, a line, or a copy of the price. Two fingers held still measure between two bars;
  - what you hold, its stop and its target carry their words on their lines, and keep a tag at the edge while their price is out of view. Tap a line for its handle, then drag it: the bar says the new price, and Review opens the change, which is confirmed with Face ID or Touch ID. While the ticket is open over the chart, the lines of the order being written move its prices;
  - price alerts: drag one to move it, tap it to remove it. The server watches them;
  - 18 indicators, set in a low sheet with the chart in view. Tap a name in the legend to hide, change or remove it. Two study panes at a time share the bottom of the plot;
  - 17 drawing tools with touch handles, the one used last at hand in the bar, and notes. Drawings are synced per symbol with the desktop. Each edit is kept on the phone until the server has it, and is marked while it waits. Indicators, series type and scale stay local to the phone;
  - until a new symbol or interval has bars, the chart before it stays, pale. With VoiceOver the chart is read in words, with a button for each order, alert and drawing.
- **Option chain.** The strikes stand beside the candles on one price scale, the dearest at the top: a strike's row is at the height the chart has its price, and both move together. Folded, the candles are painted in the strikes' own canvas; unfolded, the whole chart follows the rows.
  - It opens at the money: for every symbol and expiration, and again when a cached price turns live. Once your finger has moved it, it stays where you left it, and picking or clearing a leg never moves the strikes.
  - Tap a bid to sell or an ask to buy. Only a tap acts: a finger that moved, or one that stops a list still coasting, picks nothing. The watchlist follows the same rule.
  - Each expiration says its days left and expected move, with E and D for earnings and dividends before it. Hold one for the rest in the system's menu: weekly, monthly or quarterly, morning or afternoon settlement, the root, implied volatility and the move in %. At the largest text the strip is one menu.
  - Across both sides: the price, the 1σ and 2σ expected-move lines and the picked legs' breakevens. Positions are filled tags, working orders outlined ones. Once the price is scrolled out of view, the heading between Calls and Puts says it, with an arrow; a tap goes back to it.
  - The Columns menu has the desktop's list. Bid and ask always show; of the rest, as many as the width takes, the one chosen last first. The menu says which wait for room.
  - The Strategies menu builds calls, puts, debit and credit verticals, straddles, strangles and iron condors at the money. "Pick several legs" makes the next strike join the order; without it, a strike takes its place. It belongs to the order: it stays as you left it on every tab and through folding and turning, until you change it or the order is sent or cleared.
  - Picked legs take the bar above the tabs: what they are, the credit or debit at mid, and Trade, which opens the ticket. Where there is room it adds the most they make and lose, the breakeven, the chance to gain and theta. Where there is little, the legs are counted. Legs on another underlying than the one on screen name it. An order has one underlying: a strike of another one starts a new order.
  - When a strike or a strategy takes the place of an order, Undo is in the bar for five seconds and in the Strategies menu after that. It brings the order back exactly as it was, price included. An order that was sent never comes back.
  - "Show risk" in the Strategies menu opens the **risk graph**: P/L at the first expiration and today (Black-Scholes with each leg's live IV), with breakevens and the most it makes and loses. Its width follows the strikes, the breakevens and the expected move.
- **Volatility views.** Vol, beside Chain in the navigation bar: smile, term structure, 25-delta skew, a heatmap by delta, and a 3D surface you turn with a finger (double-tap to reset). They are live from the server's surface, and touching one selects a strike or an expiration for the chain too. Under them stand IV rank and percentile, HV 30, implied less historical, the expiration's put/call ratios, earnings, ex-dividend and liquidity, as many as fit; a tap shows all.
- **Ticket.** Stocks, options (up to 4 legs) and futures:
  - order types LMT, MKT, STP and STP LMT;
  - time in force DAY, GTC, EXT, GTC EXT and GTD, with the iPhone's own date picker. It starts a week ahead and never goes past the first expiration in the order (`lib/gtd.ts`);
  - OTOCO brackets.
  - A price takes a comma as the decimal sign (`0,65`). With three digits after it (`1,234`) it can also mean 1234, so that is refused, except where the price step has three or more decimals, as with some futures, and 1.234 is on that step. The line under it says what that instrument takes ("Max 2 decimals", "Steps of 0.03125"), in words that can be followed on a number pad without a point.
  - It is always reviewed (dry run) first, showing the BP effect, fees and warnings.
  - The send button spells out everything the server will send, each bracket exit with its own price and time in force: `BUY 1 AAPL · LMT 277.95 · DAY · TP 290.00 GTC / SL 270.00 GTC · LIVE`. Exits are GTC, also for a DAY or GTD entry. The same words go to the biometric prompt, but Face ID may scan without showing them: the button is where to read them.
  - Send stands under the review and its warnings, in the same scroll area, so nothing is signed before it has been on screen.
  - A tap meant for the screen before never sends. Every button that sends, approves or confirms is off and dim for a second from when its review is shown and can be answered, also if the button is still to be scrolled to, and takes only a press that begins after that; when what it stands for changes, the second starts again. Swiping an agent's request away rejects it, and counts from when the swipe began; in that first second its sheet cannot be swiped away. One press answers one order or request (`app/ActButton.tsx`, `lib/press.ts`).
  - After a price change the result follows the order through every replacement: "Working · order 1000005 · changed from 1000002". The line above it says what the order is now, its new price included, and a bracket's changed exits, from the same record as Orders, also when another device changed it. It says "Cancelled" only when nothing of the order still works, and that the order was changed while the newer one is not known here yet (`packages/core/src/changed.ts`).
  - When trading is off, the ticket says why: read-only, a missing permission, or the trade key.
- **Positions and orders.**
  - Positions are grouped by underlying, with day and open P/L, delta and theta.
  - Tap an underlying to follow it. A future's heading ("/ES") opens the contract you hold, the nearest of several; with only options on it, it is no link.
  - Tap an option to open its underlying's chain at that expiration and strike, with the ticket ready to buy or sell exactly that contract. Nothing is staged by the tap, and a staged order stays.
  - Contracts are named in words everywhere, "SPY 12/29/26 690C", also in the server's review and in the Face ID prompt (`plainWords` in `packages/core/src/orderWords.ts`).
  - Tap a working order to open it in place, with Change price and Cancel order. Swiping the row, or tapping its price, is the shortcut. Both are reviewed, then confirmed with Face ID / Touch ID. Each row shows its order number, and its bracket's. An order inside a bracket offers both "Cancel bracket" and "Cancel order".
  - A cancel is reviewed first: the server lists every open order it ends (side, remaining quantity, price, stop, time in force), and Face ID / Touch ID signs that list. If one of them only has less left to fill by then, it still goes out, and the result says how much filled. If anything else changed, or a bracket's entry got its first fill, so that there is now a position the cancel would leave without its exits, nothing is sent and the new list is shown.
  - Each row names the size that is left to fill (4 once 6 of 10 have filled), also when a report leaves the remaining quantity out (`leftOf` in `packages/core/src/orderWords.ts`, which the chart lines, the ticket and the results use too). A closed order names its original size.
  - A price that an order's report leaves out is said to be unknown ("95.00/limit unknown", and the same on the chart's line, which then can't be dragged). Only a market order is "MKT".
  - Filled and closed orders from today are listed below.
  - Orders whose outcome is unknown stay at the top until the server finds out what happened, with a "Check now" button. The app never repeats a cancel by itself: once a check shows its orders still working, the server offers another one, which is reviewed and signed like the first.
  - A price change is confirmed in the server's words too: the order as the server has it now, and what it becomes. This phone's own copy of the order is not shown once the change is reviewed.
  - What you sent is not forgotten when the app is closed, paired again or away at another server. When it is back it asks that server for each one: unknown until it answers, then "Never went out", or that it was sent, filled or rejected, until you hide it. The same goes for an answer that came while you were not looking, before iOS closed the app: that a cancel, a change or an order was refused is said at the next start. (A cancel that simply cancelled is only shown on its order.) It never sends one again.
  - A cancel that did not simply cancel (partly filled, rejected, or a bracket whose orders ended differently) stays there too, until you hide it on this iPhone. Hiding covers what was shown: it comes back when the server learns more, or when the outcome turns out to be another.
  - A bracket whose entry filled can still lose its stop loss or take profit: rejected, expired, or cancelled somewhere else. The entry's own result then still says "Filled", so the loss is told by itself, on every screen: "No stop loss is working for bracket #1000000 (MSFT, …0001). Ended: #1000002 Rejected: Exchange closed." It stays until you dismiss it, also offline and after a restart, and until then the bracket's orders say it too. Notices take at most a third of the screen and scroll from there. If another of its orders ends after that, it is told again. This is for brackets sent from this iPhone. Watch the exits of others in Orders.
  - With more than one account on the login, you pick which one to look at. Orders and their results always name the account they were reviewed for, whichever one is selected.
  - Each position shows its day and open P/L. In a narrow pane or at large text they share a column, and mark, average and greeks go first.
  - The account line shows NET LIQ, DAY P/L, option and stock BP and the account, as many as fit, in that order. P/L moves with the quotes, each number in a place wide enough for the day, so nothing beside it moves.
- **Agent approvals.** MCP order requests from the server appear as a sheet. Approving needs Face ID / Touch ID and the review's warnings on screen; rejecting needs neither. A phone without a trade key says so first, offers to turn it on, and can leave the request to another device: closing the sheet does not reject it.
- **Settings.**
  - Server: address, connection state and read-only, which any device can turn on and only an admin can turn off. Turning it on asks first: it stops trading for every device on the server.
  - This device: name, permissions and trade key.
  - Lock on open, and lock after idle (1, 5, 15 or 60 minutes, or never; default 5).
  - Appearance, haptics and chain width.
  - Diagnostics (startup times), about and credits, unpair.

## Layouts (iPhone Duo)

`lib/layout.ts` picks the layout from the size class, the hinge, the window segments and the reserved regions. Each pose was measured on the Duo simulator:

| Pose | Window | Layout |
|---|---|---|
| Closed (outer screen) | 466×678 pt, compact; clock and camera at the top right | One pane. iOS puts the tabs and the screen's buttons in a rail at the right. |
| Closed, on its side | 678×466 pt; the camera at the top left or the bottom right | One pane. |
| Open flat (inner screen) | 951×669 pt, regular | The tab's own pane beside the chart, with a draggable edge between them. A ticket is a panel over the chart. |
| Open, upright | 669×951 pt | The chart above the tab's own pane. |
| Half open (book) | Two 455.5 pt segments around a 40 pt fold | The chart on one side, the tab's own pane or the ticket on the other. Nothing sits under the fold. |
| Half open, rotated (tabletop) | Segments stacked | The chart above the fold, the rest below. |
| iPhone 18 Pro | Compact | One pane, the tabs at the bottom |
| iPad | Regular | As the open Duo, or as the upright one where it is narrow; the tabs at the top |

**The system's own bars.** The tabs (Chart, Options, Lists, Portfolio, Search), the navigation bar, the sheets and the menus are UIKit's, through One (`routes/`). Above the tabs stands one glass bar on every tab (`app/SymbolBar.tsx`): the symbol all tabs follow, its price, SIM while orders are not real money, the chart's interval, and Trade. Swipe it for the next symbol of the list, pull it up for the whole quote, tap it to find another. Its place and height never change; what is going on takes the place of what cannot be used meanwhile.

**Nothing hides under a bar, the housing or the clock.** The chart runs beneath the system's bars, but its axes, its last bars and every row end clear of them: `underBars()` and `clearIn()` say what covers each pane, `spaceIn()` and `sheetSpace()` do the same for full pages and sheets. No device is named in any of them. Notices float above the bar and push nothing.

**Text sizes.** The app follows iOS text size (`lib/textScale.ts`). Content grows up to 200%; bars and tabs up to 130%, as iOS does with its own, and all of them stay on one line. Tables drop columns before they give up size (`lib/gridFit.ts`, `lib/chain.ts`). A watchlist being edited follows the text size as far as every symbol fits on its line. The words on the chart keep their size.

Every layout reads the same stores (symbol, staged order, chart and lists). Unfolding moves the panes and keeps the state, which the layout test checks.

## Security model (client side)

- **Device key.** A P-256 key in the **Secure Enclave** (`native/DeskKeys`, Swift). It signs the server's per-connection challenge without a prompt, and is usable after the first unlock so the app reconnects instantly. Pairing sends only its public key.
- **Trade key.** A second Secure Enclave key, created with `kSecAccessControlBiometryCurrentSet`. Every signature with it shows the Face ID / Touch ID prompt, and it is destroyed when biometrics are re-enrolled or the passcode is removed.
  - The app registers it once with the server, right after pairing (one prompt).
  - The **server** refuses to send, change, cancel or approve an order from an iPhone unless that key signed that exact order, in that account, on this connection, once (PROTOCOL.md §2a). Without a key, before setup or after a reset, it refuses them all. A bug in the app's JavaScript cannot trade without your face or finger.
  - Handing trading power on (turning read-only off, here) needs the same signature.
  - The app counts only a key that asks for your face or finger. It replaces any other key it finds under that name.
  - The app does not trade at all with a server too old to check the signature.
  - If the key is lost, an admin runs `tdsrv devices trade-key-reset <id>`.
- **No password, ever.**
  - Face ID / Touch ID unlocks on open and after the idle timeout. Touches and typing anywhere, in a sheet too, count as use.
  - The lock screen is a window of its own above every sheet, dialog and keyboard (`native/DeskKeys/LockWindow.swift`). While it is up, nothing beneath it can be seen, tapped or read by VoiceOver. What was open stays open: the staged order and the sheet are there after unlocking.
  - While locked, nothing that acts runs either: `lib/deskClient.ts` and `lib/lock.ts` refuse every order, approval, pairing and settings change.
  - Too many failed attempts, or turning Face ID off for the app in iPhone Settings, do not open it.
  - With a lock on (on open or after idle), the same window covers the app in the app switcher.
  - The app stays paired until you unpair it or the server revokes it; a revoked device is told so and stops.
  - iOS keeps the keys when the app is deleted. An app with no pairing drops them when it pairs, so after a reinstall the phone is a new device with the new code's permissions, and its Face ID key is set up again.
  - Deleting the app also deletes its record of what it sent (`lib/sent.ts`, below). Orders and cancels sent from an earlier install are not tracked by the new one, not even one whose outcome was unknown. The app says so once, after the first pairing of a new install (`lib/install.ts`): check Orders and Positions. An update, and pairing again, keep the record.
- **Launch cache.** The cache of quotes, account and lists sits in the app's sandbox (One.Storage) so the first frame has content. Keys live only in the Secure Enclave and keychain.
- **Order calls.** They all go through `lib/orders.ts`, on the server's order intents (PROTOCOL.md, "Order intents"). The steps are in `lib/orderFlow.ts` and `lib/ticketMachine.ts`: editing → reviewing → reviewed → sending → sent.
  - The server stores the reviewed order. The app shows that stored order, in words made from it and not from the ticket, signs it, and sends only its id and account.
  - Any edit drops the review, and so does a change to the account that would make it a different order.
  - Only a passing review can be sent, and only once. The app never repeats a send.
  - If the answer is lost, the outcome is shown as unknown. The app asks the server until it knows; what it shows then comes from the server's intent events.
  - "Not sent" is only said for an outcome that means nothing went out. A report with no outcome, or with one the app does not know, counts as unknown: it never replaces what an earlier report said, and the app asks for that intent again (`saysOutcome` in `lib/intents.ts`).
  - Once a place, change or cancel is confirmed, its answer belongs to the app, not to the screen it was confirmed on. The sheets of a change and a cancel are drawn over the whole app (`app/OrderSheets.tsx`), so a fold or a turn leaves them open. If the sheet or the ticket is gone when the answer comes, or goes before it could be read (a second in view, not under another sheet), the answer is a strip on whichever screen is up (`lib/answers.ts`). A change, a cancel or a close that went as asked closes its sheet by itself, and a strip leads with what was done ("Stop moved to 583.38", "Bought 1 QQQ at 619.41", `lib/resultWords.ts`) and takes the place of the older one about the same order. A strip about something that went as asked leaves by itself after six seconds in view, and is back when more becomes of its order. One that was refused, is unknown or filled in part stays until it is closed. While another account is on the screen, a strip waits until its own is shown again. A sheet that says why a change or a cancel did not go out has told it after a second in view, or when it is closed. A sheet closed before confirming only forgets its review.
  - Right before a signed action leaves, its id is saved (`lib/sent.ts`) with the server, live or simulator, the device this phone was then, and the time. Nothing of the order is saved, and no key. If the server turned the send away and kept only its review (read-only mode was on, for example), the reason is saved too, so a restart says "Never went out" and why, not "unknown". After a restart the ticket is empty, so every saved send without a result, or with one nobody has seen, is a strip on every screen: that it was sent and is not known yet, and then what became of it. Closing the strip hides what it says then, also after another restart; another outcome brings it back. An order whose strip was closed as sent, and that fills later, is no new strip: Orders shows that, and keeps its own notice (`untold` in `lib/intents.ts`). On every connection the app asks that server for its ids (`intents.get`). One goes when its result is known and was as asked, or was seen: one that was refused or rejected stays saved until the ticket or its sheet has shown it, and after a restart until its notice in Orders is dismissed. An order or a change that was accepted while you were not looking stays too, for 30 days: that it went out is no news after a restart, but a rejection that followed is. A cancel that cancelled stays 30 days, because tastytrade can report a fill late. Every send still waited for is kept, and the 100 newest settled ones.
  - A bracket is also kept in `lib/brackets.ts`, until none of its exits can be lost any more: what is known of its orders, and what was told and dismissed. The server's last record of it is saved too, because the server drops that after 90 days while a GTC exit can still work. From then on the account's orders alone are followed. When an exit counts as gone is decided in `packages/core/src/brackets.ts`, for every app. The app looks only while the account's orders and the server's list of actions have both arrived on the current connection, and waits up to 5 s for a report that may explain it, such as a change's new order. One that ended without a fill is kept 30 days, because a fill can be reported late.
  - What Trade shows belongs to the server and environment it came from: the ticket, its review, a result, and the same of a price change or a cancel. When the phone goes to another one, all of it goes (`forgetServerData` in `lib/conn.ts`), and an answer that comes later is dropped. The saved ids stay, so what became of a send is told when that server is paired again.
- **Not supported yet:** servers with **self-signed certificates** (pinned fingerprint in the pairing link). The system WebSocket cannot pin a certificate. Use a CA certificate (`tailscale cert`, Let's Encrypt) or the tailnet / LAN address over HTTP (allowed by `NSAllowsLocalNetworking`, and by an exception for Tailscale's 100.64.0.0/10). The app refuses such a link with that explanation. The fix is a small URLSession WebSocket module in Swift.

## Develop

The app is a workspace package (`@tasty-desk/mobile`): `pnpm install` links `@tasty-desk/core`, `protocol` and `charts` into `node_modules`, and One builds them from source. One's own tooling is the standalone CLI (`~/.local/bin/one`, 3.18.0); it needs no npm dependencies. `pnpm typecheck` at the repo root checks the app's types too, also in CI, where there is no CLI: `tsconfig.check.json` takes them from the npm package of the same version (`one-types`), so raise both together.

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
# open the printed tastydesk://pair?... link on the simulator (the app shows the
# server and pairs when you tap Pair), or paste it into the pairing screen
```

On the simulator: enrol Touch ID / Face ID under Features › Touch ID / Face ID › Enrolled, or with `xcrun simctl spawn <udid> notifyutil -p com.apple.BiometricKit.enrollmentChanged`. Answer a prompt with Features › Matching Touch, or `notifyutil -p com.apple.BiometricKit_Sim.fingerTouch.match`.

Pure logic has unit tests in the repo's vitest run (`unit/`): the ticket, the order flow and its state machine, accounts and intents, prices, Black-Scholes and the risk curves, the Duo layouts, formatting. Double and stray taps on the screens that act are tested in `unit/doubleTap.test.ts`. How the app cancels is tested against a real simulator server, in `apps/server/tests/phoneCancels.test.ts`.

## Tests on the iOS Simulator (`one test`)

The suites in `tests/*.one.test.ts` drive the real app against a real `tdsrv --simulator`. Each file starts its own server on a random port (`tests/support/server.ts`), and `replaced` one per case.

| Suite | What it checks |
|---|---|
| `pairing` | A wrong code is refused. A pairing link pairs the device (Secure Enclave key), turns on the trade key and goes live. The server lists the device with the right permissions and a trade key. |
| `pairing` (opened links) | A link opened from outside the app shows the server's address and name and pairs only after Pair; a second link takes the place of the first, and a bad code is refused. While paired, an opened link says so, changes nothing and is not used after Unpair. Any other `tastydesk://` link leaves the app as it was, Settings still open. |
| `lock` | Locked over the desk and over Settings: only the lock screen can be found, a cancelled or failed check keeps it up, no password field ever appears, and a passing check brings back what was open. |
| `watchlist` | Prices stream and change. Search suggests JPM; picking it selects it, adds it to the list and goes live. The Search tab brings the keyboard up when it is empty and not over results, and its rows stand still. Dragging the first symbol down three rows and back updates the server's saved order. |
| `ticket` | Bid, mid and ask follow the market. The ticket opens with an order in the symbol on the chart. Review first, then the exact send text. Edit drops the review. Once sent, the ticket closes and a notice says so. The send is signed with the trade key (the server's audit log says so), and there is exactly one submit. |
| `ticket` (folded Duo) | A DAY buy with a take profit and a stop loss: the review is in view without scrolling, and Send names both exits as GTC. |
| `ticket` (folded Duo, no stop price) | Review says "Enter a stop price" in view, also when it fails twice in a row. |
| `ticket` (read-only) | Read-only disables sending and says why; review still works; no order reaches the server. |
| `orders` | Place, open the order with a tap, change its price (typed as `1,04`, the way many regions' number pads do, then one tick up), see the notice say the new price and leave by itself, and cancel with a swipe, after the review that names the order: three server intents, each signed once with the trade key and sent once. |
| `orders` (fold) | The notice of what was sent stays through a fold, and leaves by itself. The sheet of a cancel stays open through a fold, sends the cancel after it, and the result is told as a notice. |
| `replaced` | The old order's end is reported late (`apps/desktop/scripts/late-reports.mjs`): after two changes and a fill the notice says Filled and no old order works; a bracket whose changed stop is cancelled or became a limit warns once; after a rejected or an unanswered change the old order still works. |
| `orders` (positions) | A tapped option opens its chain, and the ticket, the server's review and Send all name that contract in the same words. The ticket says "2 short"; Close 2 fills in the order for both, sends nothing, and goes while the ticket is that order. The heading of a future opens the contract that is held. |
| `chart` | Two taps on the bars put the app's bars away, and two more bring them back. A held price offers an order, an alert and a line: the line can be deleted again, and the order only opens the ticket, with nothing up for review. An indicator goes on, opens its settings and goes off in the sheet. |
| `chain` | A one-tap vertical stages two legs, the risk graph shows breakeven and max profit, and the ticket shows the VERTICAL. |
| `chain` (what a tap does) | "Pick several legs" stays on through another tab, unfolding, turning and folding, and goes with the order. Without it a strike replaces the order, and Undo brings it back with its price. Scrolled away, the price is in the heading. |
| `taps` | In the chain and in a long watchlist: a tap that stops a coasting list, or a finger that drifts, stages and picks nothing; a still tap does, and the list stays where it was. |
| `chainOpen` | The chain opens at the money, is scrolled far away, and opens at the money again for another expiration. |
| `readable` | In every pose of the Duo, on every tab, at 90%, 100%, 135% and 200% text: no text is cut, written over, or under the housing, the clock or the home indicator (`lib/audit.ts`). |
| `layout` | Closed and iPhone → one pane; flat → panes side by side; book → split row; tabletop → split column. The staged order and its open ticket survive every change. A total and a held future's figures stay, dimmed, once the server drops the phone. |

**Run them with a test build.** A release-mode build cannot be driven: the runner needs One's diagnostics, and `TD_TEST_HOOKS=1` also compiles in the fixtures and the biometric stub.

```bash
cd apps/mobile
TD_TEST_HOOKS=1 one build --target ios-simulator       # diagnostics + /fixture route + biometric stub
scripts/sim-for-tests.sh <iPhone simulator udid>       # once after the simulator boots
one test --target ios --device <iPhone simulator udid> \
  --app ".one/native/ios-simulator/Tasty Desk.app" --scheme tastydesk
```

They run on the iPhone 18 Pro simulator (iOS 27.2). The native drag test runs alongside the streaming watchlist case on the same simulator.

Things to know:

- **`scripts/sim-for-tests.sh` makes the simulator listen to the runner.** Once something has started the simulator's `dtuhidd` service (Xcode's newer device tools do), touches sent by One 3.18 no longer reach the app and every one ends with "did not acknowledge settle". The script stops it, and turns on accessibility, without which `getByText` finds nothing. It also answers iOS's one-time "Open in Tasty Desk?" for links opened from outside the app (the pairing suite opens them with `simctl openurl`): left on screen, that prompt takes every later touch.
- **`getByText` matches a whole text node, and `text()` reads only controls.** Look for the full line, or for a test ID.
- **The runner sees nothing inside `role="tablist"`**, and it counts the desk beneath the lock screen: what iOS itself exposes while locked is checked with `agent-device snapshot`.
- **It counts only what is in view**: wait for something at the top of a page that scrolls. After a touch on the lock screen (a window of its own) it settles on no later touch, so those cases end there.
- **Wait for the keyboard before tapping what it moves** (`type()` in `tests/support/app.ts`).
- **With `pose=iphone` the runner's own tap on Send does nothing**, so the order suites use `pose=closed`. A real touch in the same place sends the order (checked with `agent-device press`).
- **`--scheme tastydesk` is required.** Tests open fixture deep links (`/fixture?reset=1&pair=…`).
- **The release build has no hooks.** `TD_TEST_HOOKS=1` defines `__TD_TEST_HOOKS__`, which turns on the `/fixture` and `/bench` routes, the stubbed biometrics and a non-biometric trade key. Without it, those branches are constant-false. A test build also keeps its keys, pairing and cache under names of its own (`test.…`), so a normal build installed over it starts unpaired.
- **The iPhone Duo simulator cannot be driven by One 3.18's test runner.** Every touch ends with "The iOS test app did not acknowledge settle", even for the stock `one create` app's test, which passes on the iPhone 18 Pro simulator. So:
  - The suites run on an iPhone simulator and force the Duo's measured window shapes (`pose=closed|flat|book|tabletop`, `lib/testing.ts`), at their real height.
  - The real fold was checked on the Duo simulator with `agent-device fold closed|open|half-open` (the screenshots above).
- **Streaming canvases never settle.** The runner waits for the app to settle after each touch, so tests pass `canvas=0` to swap the chart and canvas grids for placeholders. The canvas renderers are covered by the benchmark and the screenshots.
- **The benchmark is opt-in:** `TD_BENCH=1 one test bench/grid.one.test.ts …`, or `scripts/bench-grid.sh`. The runner waits at most 5 s for a page to settle, and the canvas grid settles only when its feed ends, so that case measures 2 s. The script measures 20 s.

## Performance

See [docs/PERFORMANCE.md](docs/PERFORMANCE.md):

- **Dense tables:** the Skia canvas grid holds 60/60 fps with zero long frames under streaming, where text rows drop about 5% of frames. It is the default. With VoiceOver or Switch Control on, the tables are text rows, where each bid and ask is a button.
- **Startup:** on the Duo simulator with protocol v2, median cached content took 1.58 s and live quotes 1.62 s. Even a nearly empty One app took 1.22 s to reach its JS timing module. Both budgets still need checking on hardware.
- **Resume:** live again in 12–26 ms.

## Release (TestFlight)

`one.config.ts` sets:

- the name Tasty Desk, bundle id `dev.wynn.tastydesk` and team `G6U9X94K54`;
- version 0.2.8, iOS 18+, iPhone and iPad, every orientation, dark by default;
- the icon from `assets/icon.png` (1024 px, full bleed, opaque; made from `assets/icon-ios.svg`) and a launch-screen mark;
- the Face ID, camera and local-network usage strings;
- `ITSAppUsesNonExemptEncryption = false`;
- no push entitlement.

One command archives, signs, checks and validates the build. With `--upload` it then sends that same `.ipa` to TestFlight, for internal testers only:

```bash
export APPLE_API_ISSUER=<issuer id> APPLE_ASC_KEY_BUNDLE_B64=… APPLE_ASC_ADMIN_KEY_BUNDLE_B64=…
apps/mobile/scripts/release-ios.sh <build-number>            # everything but the upload
apps/mobile/scripts/release-ios.sh <build-number> --upload
```

It needs a Mac with Xcode 27, Node, pnpm and One CLI 3.18. Each upload needs a higher build number than the last. A key bundle is `{ echo AuthKey_XXXX.p8; cat AuthKey_XXXX.p8; } | base64`.

- **It refuses** a dirty tree, a commit that is not on GitHub's `main`, and a build with test hooks. It uploads only a commit whose GitHub checks have all passed.
- **Signing** uses the team's cloud-managed Apple Distribution certificate, so none has to be installed. Apple allows that only to an Admin key, which is used for nothing else; an App Manager key does the rest. The team's account also signs other apps, so the script stops before signing when no managed certificate is valid for another 91 days (signing would create one), and stops before uploading when signing changed any certificate.
- **It checks the `.ipa`**: bundle id, build number, signature, team, certificate and entitlements, then Apple's own validation. The build output is removed when it ends.

**Before submitting:**

- Export compliance: no non-exempt encryption (TLS and system crypto only).
- The App Privacy answers: no data is collected by the developer. Everything goes to your own server.

## Not done yet

- **Self-signed certificate pinning.** Needs a Swift URLSession WebSocket module; see the security model above.
- **Live QR scanning on a device is untested.** The simulator has no camera; VisionKit's scanner is guarded off there. The deep-link path (scan with the Camera app, which opens `tastydesk://pair`) was tested.
- **Hardware numbers.** Startup and CPU were measured on a 60 Hz simulator. Testing 120 Hz gesture pacing still needs a phone (docs/PERFORMANCE.md).
- **Second open() in a test.** The iOS runner allows one `open()` per test, so later fixture changes go through a hidden control in test builds (`FixtureControl` in `app/App.tsx`).

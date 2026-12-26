**Tasty Desk 0.2.6 for Mac** lets you choose your columns, sort by P/L and hear when an order fills or a symbol reaches your price.

**Sending live orders is not release-ready.** Keep the server read-only and devices at `read` + `preview`. Use tastytrade’s own app for real orders.

## Working with positions and orders

- **Right-click a row, chart, tab or text field.** Copy a row, put a chart price in the ticket or move a tab to another window. No menu sends, changes or cancels an order on its own.
- **Choose Columns** in Positions or the watchlist. New Positions columns include days to expiration, market value, day change %, open P/L %, gamma, theta, vega and implied volatility. Click the number above **Close** to see columns that don’t fit.
- **Click a heading** to sort Positions, Orders or a watchlist. Click again to reverse the sort and a third time to clear it. Rows stay put under the pointer. A hollow arrow means the list is waiting to sort again.
- **Press ⌘F** in Positions or Orders to find a symbol. Escape clears the search. Positions groups holdings by underlying. Click a group to fold it down to one line with totals for day P/L, open P/L and delta.
- **Rename a watchlist** or choose **Own order** and drag symbols into place. With the watchlist selected, ⌘Z undoes an addition, move or removal.

## Fills and price alerts

**Order notices.** A fill or rejection appears in the status bar with a sound. Click the line to see the order. The speaker button mutes the sound. If Tasty Desk is in the background, macOS can also show a notification. The app skips a second notice for a rejection it’s already showing.

If part of an order fills and the rest is rejected, the notice shows both, even if the reports arrive out of order.

**Price alerts need server 0.2.6 and real-time prices.** Right-click a watchlist row and choose **Price alert…**, or click the bell beside a chart price. Drag the line on the chart to move the alert. Alerts work in read-only mode and never place orders.

- Set a price above or below the last trade. The first trade the server sees at or past that price triggers the alert once. Bids and asks don’t count. For stocks and stock options, only regular trading hours count.
- The server keeps watch while it runs, even with the Mac app closed. A connected Mac announces alerts just like fills. On reconnect, it announces alerts triggered while away if they’re still in **Reached**. On first connection, earlier alerts appear silently. Click the status bar bell to see up to 50 reached alerts.
- After a server or data outage, the server checks the latest trade as soon as prices return. It can miss a move that reverses during the outage or between updates a tenth of a second apart.

## Around the desk

- Start typing a symbol anywhere in a panel that has a symbol box. Return selects the highlighted symbol and Escape restores the old one.
- Double-click a tab to fill the window or put the other panels back. **⇧⌘T** reopens the last closed tab or window. **⌘/** opens **Help → Keyboard Shortcuts**.
- Indicators, chart type and scale stay with the chart when you switch symbols. These settings no longer sync across devices. Drawings still follow the symbol across devices.
- The option chain keeps your chosen expiration when available. Time & Sales holds your place while you read older trades.
- A new ticket uses the size of the last accepted opening order of its kind, or 1. Stocks, stock options, each futures product and its options have separate sizes. For a bracket with an entry price, it shows potential gain or loss at each exit in dollars and percent, before fees.

## Fixed since 0.2.5

- **⌘Z on a chart could undo a change in the order ticket behind it.** It now undoes a drawing on the selected chart and leaves the ticket alone. **⇧⌘Z** redoes the drawing.
- The watchlist, option chain and Time & Sales could look blurry after you moved a window between displays. They now adjust to the new screen.
- If the server couldn’t look up a contract, yesterday’s close could appear as its mark. Both apps now show dashes for that contract’s mark and P/L while the 0.2.6 server retries.

## Update the apps

The new apps work with server **0.2.4 or 0.2.5**, including the Mac menus, columns, sorting, charts, ticket and order notices. Update the server to **0.2.6** for price alerts and automatic retries of failed contract lookups.

- **Mac** — Download the signed and notarized disk image for [Apple silicon](https://github.com/wynn-dev/tasty-desk/releases/download/v0.2.6/Tasty-Desk-0.2.6-arm64.dmg) or [Intel](https://github.com/wynn-dev/tasty-desk/releases/download/v0.2.6/Tasty-Desk-0.2.6-x64.dmg). Quit Tasty Desk, open the disk image and drag Tasty Desk into Applications. Choose **Replace**.
- **iPhone** — Open TestFlight and tap **Update** next to Tasty Desk. Keep the existing app installed. Apart from the shared pricing fix, there are no visible changes on iPhone.

## Upgrade the server from 0.2.5, 0.2.4 or 0.2.3

You can update the apps or the server first. Your login, pairings, permissions and settings stay in place.

For a Linux x64 user service with `tdsrv` in `/usr/local/bin`, run this as the user who runs the service. Check `tdsrv status` first for the right data folder and `readOnly on`. Skip `init` and `login`.

```bash
(
  set -e
  cd "$(mktemp -d)"
  curl -fLO https://github.com/wynn-dev/tasty-desk/releases/download/v0.2.6/tdsrv-linux-x64
  curl -fLO https://github.com/wynn-dev/tasty-desk/releases/download/v0.2.6/SHA256SUMS
  sha256sum -c --ignore-missing SHA256SUMS
  sudo install -m 755 tdsrv-linux-x64 /usr/local/bin/tdsrv
  tdsrv service restart
  tdsrv version
  tdsrv status
)
```

Look for `tdsrv-linux-x64: OK`, version `0.2.6`, `server running`, the same device count and `readOnly on`. Use `tdsrv service logs` to follow the account connection.

For Linux arm64, substitute `tdsrv-linux-arm64`. On Apple silicon, use `tdsrv-darwin-arm64` and `shasum -a 256 -c --ignore-missing SHA256SUMS`. For a new server, a foreground process or a system-wide service, see the [setup and restart instructions](https://github.com/wynn-dev/tasty-desk/blob/v0.2.6/README.md#install-the-server). From 0.2.2 or earlier, read the [0.2.3 upgrade notes](https://github.com/wynn-dev/tasty-desk/releases/tag/v0.2.3) first.

Not affiliated with tastytrade, Inc. Trading involves risk.

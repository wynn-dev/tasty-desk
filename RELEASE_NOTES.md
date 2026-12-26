**Tasty Desk 0.2.8** makes it easier to follow an order while you switch panels, symbols or accounts on the Mac.

**Sending live orders is not release-ready.** Keep the server read-only and devices at `read` + `preview`. Use tastytrade’s own app for real orders.

Before sending again, check fills and final order status in tastytrade's app.

## On the Mac

- **⌘4 selects the order ticket.** Press Tab or click inside it before using **⌘↵** to send a reviewed order. If you’re already inside the ticket, ⌘4 leaves you there. Other panels take keyboard input as soon as they open.
- A slow symbol lookup can no longer replace an order you just put in the ticket from another panel.
- In **Orders**, the price you’re editing stays visible when you change filters. If you switch accounts, you’ll see which changes went unsent.
- If a price change review expires on a chart, the chart tells you nothing was sent. Drag the line again to review a new price.
- Watchlists and tab titles show options by expiration date, strike and call or put, like **AAPL 12/18/26 270C**.
- **Update** still shows the available version if you turn off automatic updates mid-download. It also links to instructions for custom server folders.

## Installing

- **From 0.2.7**, the Mac app updates when you quit after the download. A server running as a user service updates on weekends. To update sooner, choose **Update → Update both** on a Mac that already has trade permission. With read-only permissions, run `tdsrv update` on the server.
- **From older versions**, follow the [README instructions for upgrading by hand](https://github.com/wynn-dev/tasty-desk#upgrading-by-hand). System-wide servers and servers started by hand need a manual update every time.
- **iPhone** — Look for build 10 in TestFlight.

Not affiliated with tastytrade, Inc. Trading involves risk.

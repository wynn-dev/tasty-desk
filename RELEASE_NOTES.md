Tasty Desk 0.2.3 shows the right dates on charts, keeps your desk in shape and loads large saved data. The Mac app is signed with a Developer ID and notarized by Apple.

## What it's for now

Watching the market and your account. **Sending live orders is not approved yet.** Start the server with `tdsrv start --read-only`, and keep every device at `read` + `preview`, which is what a new device gets. Use tastytrade's own app for real orders.

## New since 0.2.2

- **Charts show the right dates.** Daily, weekly and monthly bars no longer show the day before, and the 1st of a month counts in its own month. Your drawings stay where they are.
- **Bars missed during an outage** now appear on the open chart, without a reload.
- **Log scale** shows prices on short-term charts too.
- **Your desk keeps its shape (Mac).** Moving a tab no longer squeezes the chart or the ticket to a strip. Plug the same screens in again and your saved layout comes back, with the panels and windows closed since.
- **Balances tastytrade doesn't send show a dash**, not $0.00.
- **Large saved data loads (Mac).** With more than 4 MB of drawings and settings, the Mac app now connects and loads it all. Update both the server and the Mac app. Until then, chart changes made offline on that Mac may not reach your other devices.
- **iPhone charts:** charts with many indicators are drawn with far less work, stay where you scrolled, and ask before removing all drawings.
- **iPhone options:** strategy buttons near the end of the strike list are greyed out instead of using the same strike twice. The largest loss of a short put is right, and strategies whose risk can't be worked out show a dash.
- **iPhone, also:** Settings says "Unknown" about tastytrade while the server isn't connected, closing the search drops its look-up, the open watchlist's name scrolls into view, and VoiceOver reads chain prices with their strike.
- **Licences of the libraries inside** come with the Mac app and next to the server downloads. `tdsrv --version` prints the version.

## New since 0.2.1

- **Orders from tastytrade's app.** If a report gets lost, an order you place or change there usually shows up in Tasty Desk within about a minute.
- **“Orders may not be current.”** After three failed or incomplete checks in a row, the Mac and iPhone apps show this warning and the time of the last complete check, if known.
- **A question mark beside the count** in the option chain or on a chart's order line means an order is still unconfirmed.
- **One more check before sending.** Right before a close, bracket or price change goes out, the server reads tastytrade's own list of open orders. If it can't read the whole list, nothing is sent.
- **Tasty Desk reconnects on its own.** The server retries temporary sign-in failures and keeps trying to reload your account even if the outage lasts longer than 30 seconds. Paired apps try again if sign-in stalls.

## Upgrading from 0.2.2, 0.2.1 or 0.2.0

- **Before you give any device `trade`**, update the server, the Mac app and the iPhone app to 0.2.3, all of them. With an older one among them, hiding an order with an unknown outcome on the iPhone can let a second close go out.
- **From 0.2.2 or 0.2.1**, you can update the server or the apps first. The “Orders may not be current” warning needs both the updated server and an updated app.
- **From 0.2.0**, update both parts. A 0.2.0 app cannot cancel orders through a 0.2.3 server, nor a 0.2.3 app through a 0.2.0 server.

Update the Mac and iPhone apps as well as the server. If a connection drops silently during sign-in, an older app can keep waiting until you reopen it.

Your devices stay paired, and your login, watchlists, drawings and settings stay.

1. Check the running server using the commands below. If you use a custom config, pass `--config <dir>` to each command. Look for the right environment and data folder, `server running` with a PID and `readOnly on`.
2. Download, verify and replace the binary as under *Install*. Keep the same account, config and data folder. For a foreground server, press Ctrl-C before replacing the binary.
3. Restart and repeat the same checks. If read-only is unknown, wait for the server to answer and check again.
4. Open the new DMG and drag Tasty Desk to Applications over the old one.

| Setup | Restart | Checks before and after |
| --- | --- | --- |
| User service | `tdsrv service restart` | `tdsrv service status`, `tdsrv status`, `tdsrv doctor` |
| System-wide Linux | `sudo tdsrv service restart` | `sudo tdsrv service status`, `sudo -u tdsrv tdsrv status --config /etc/tdsrv`, `sudo -u tdsrv tdsrv doctor --config /etc/tdsrv` |
| Foreground | `tdsrv start --read-only` | `tdsrv status` and `tdsrv doctor` in another terminal |

**If read-only is off at either check**, stop the service with `tdsrv service stop` (system-wide, `sudo tdsrv service stop`) or press Ctrl-C in the foreground. Set `"readOnly": true` in the same `config.json`, restart and check again before connecting.

**Skip `init` on upgrades.** `init --force` rebuilds the config from defaults plus the options you give it. It keeps the server ID and reuses the data path unless you specify another one. Only `--no-read-only` clears an existing config lock. It leaves service flags alone.

Simulator orders, fills and positions start over at every server start, while pairings, watchlists and drawings stay.

Only older folders shared by the simulator and live server lose their pairings once. For those folders, stop the old server before starting the new version, then pair those devices again.

## Install

**Server on Linux** (`tdsrv-linux-x64`, or `tdsrv-linux-arm64`):

```bash
curl -fLO https://github.com/wynn-dev/tasty-desk/releases/download/v0.2.3/tdsrv-linux-x64
curl -fLO https://github.com/wynn-dev/tasty-desk/releases/download/v0.2.3/SHA256SUMS
sha256sum -c --ignore-missing SHA256SUMS
sudo install -m 755 tdsrv-linux-x64 /usr/local/bin/tdsrv
```

**Server on an Apple silicon Mac:**

```bash
curl -fLO https://github.com/wynn-dev/tasty-desk/releases/download/v0.2.3/tdsrv-darwin-arm64
curl -fLO https://github.com/wynn-dev/tasty-desk/releases/download/v0.2.3/SHA256SUMS
shasum -a 256 -c --ignore-missing SHA256SUMS
sudo mkdir -p /usr/local/bin
sudo install -m 755 tdsrv-darwin-arm64 /usr/local/bin/tdsrv
```

**A new server: set it up once, then start it:**

```bash
tdsrv init --env production --read-only
tdsrv login
tdsrv start --read-only
```

This server answers only on its own machine. To reach it from another one, add the network options from the [README](https://github.com/wynn-dev/tasty-desk/blob/v0.2.3/README.md#2-choose-how-clients-reach-it) to `init`. To keep it running in the background, use `tdsrv service install -- --read-only` instead of `tdsrv start --read-only`.

To try it without an account, use `tdsrv init --env simulator` and skip `login`.

**Mac app:** open `Tasty-Desk-0.2.3-arm64.dmg` (Apple silicon) or `Tasty-Desk-0.2.3-x64.dmg` (Intel) and drag Tasty Desk to Applications. For a new device, run `tdsrv pair` on the server, or `sudo -u tdsrv tdsrv pair --config /etc/tdsrv` for the system-wide Linux service. Add `--simulator` for a simulator running alongside the configured server. Paste the link into the app's **Server** dialog.

Not affiliated with tastytrade, Inc. Trading involves risk.

Tasty Desk 0.2.1 makes orders and cancels safer and the Mac app easier to read. Update the server and the Mac app together. The Mac app is signed with a Developer ID and notarized by Apple.

## What it's for now

Watching the market and your account. **Sending live orders is not approved yet.** Start the server with `tdsrv start --read-only`, and keep every device at `read` + `preview`, which is what a new device gets. Use tastytrade's own app for real orders.

## New since 0.2.0

- **Orders stay visible.** An incomplete order still shows its number and, when tastytrade allows cancellation, Cancel. The button stays disabled in read-only mode.
- **Orders in doubt** say “unconfirmed” while the server checks an incomplete report or an order missing from tastytrade's list of live orders.
- **Positions after a fill.** The old position dims until the server checks it. Missing costs and fill prices show a dash, as do P&L and Greeks when the contract size is unknown.
- **Clearer reviews.** You see which orders a cancel would end or how each leg affects your position. If the list or position changes before the server checks again, nothing is sent.
- **Every result stays visible.** The status bar says what came of each order, change and cancel, with its account and order. Anything that didn't work stays until you dismiss it.
- **Steadier option chain.** A click stages the option you see or nothing, the columns stay in place, and options are named in words.
- **Close stays in view** even in a narrow panel, and prices keep their cents.
- **Clearer charts.** Orders close together keep their own labels, and the price axis drags as on TradingView.
- **App lock:** locking the app ends every earlier unlock.
- **Less memory:** the strategy builder and the order ticket no longer use more and more while quotes update.

## Upgrading from 0.2.0

Update both parts. A 0.2.0 app cannot cancel orders through a 0.2.1 server, nor a 0.2.1 app through a 0.2.0 server. Your devices stay paired, and your login, watchlists, drawings and settings stay.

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
curl -fLO https://github.com/wynn-dev/tasty-desk/releases/download/v0.2.1/tdsrv-linux-x64
curl -fLO https://github.com/wynn-dev/tasty-desk/releases/download/v0.2.1/SHA256SUMS
sha256sum -c --ignore-missing SHA256SUMS
sudo install -m 755 tdsrv-linux-x64 /usr/local/bin/tdsrv
```

**Server on an Apple silicon Mac:**

```bash
curl -fLO https://github.com/wynn-dev/tasty-desk/releases/download/v0.2.1/tdsrv-darwin-arm64
curl -fLO https://github.com/wynn-dev/tasty-desk/releases/download/v0.2.1/SHA256SUMS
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

This server answers only on its own machine. To reach it from another one, add the network options from the [README](https://github.com/wynn-dev/tasty-desk/blob/v0.2.1/README.md#2-choose-how-clients-reach-it) to `init`. To keep it running in the background, use `tdsrv service install -- --read-only` instead of `tdsrv start --read-only`.

To try it without an account, use `tdsrv init --env simulator` and skip `login`.

**Mac app:** open `Tasty-Desk-0.2.1-arm64.dmg` (Apple silicon) or `Tasty-Desk-0.2.1-x64.dmg` (Intel) and drag Tasty Desk to Applications. For a new device, run `tdsrv pair` on the server, or `sudo -u tdsrv tdsrv pair --config /etc/tdsrv` for the system-wide Linux service. Add `--simulator` for a simulator running alongside the configured server. Paste the link into the app's **Server** dialog.

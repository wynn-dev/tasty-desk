Tasty Desk 0.2.1 makes orders and cancels safer and the Mac app easier to read. Update the server and the Mac app together. The Mac app is signed and notarized by Apple.

## What it's for now

Watching the market and your account. **Sending live orders is not approved yet.** Start the server with `tdsrv start --read-only`, and keep every device at `read` + `preview`, which is what a new device gets. Use tastytrade's own app for real orders.

## New since 0.2.0

- **A cancel ends exactly what you saw.** The server first lists every order a cancel ends, and only those are cancelled. If one changed in the meantime, nothing is sent and you see the new list.
- **A close only closes.** The review says what each leg does to your position. If the position has changed since, the order is refused instead of opening the opposite side.
- **Every result stays visible.** The status bar says what came of each order, change and cancel, with its account and order. Anything that didn't work stays until you dismiss it.
- **Steadier option chain.** A click stages the option you see or nothing, the columns stay in place, and options are named in words.
- **Close and Cancel stay in view** at any panel width, and prices keep their cents.
- **Clearer charts.** Orders close together keep their own labels, and the price axis drags as on TradingView.
- **App lock:** locking the app ends every earlier unlock.
- **Less memory:** the strategy builder and the order ticket no longer use more and more while quotes update.

## Upgrading from 0.2.0

Update both parts. A 0.2.0 app cannot cancel orders through a 0.2.1 server, nor a 0.2.1 app through a 0.2.0 server. Your devices stay paired, and your login, watchlists, drawings and settings stay.

1. Get the new server and check it, as under *Install* below.
2. Restart it: `tdsrv service restart` (`sudo tdsrv service restart` for a system-wide service), or stop it and run `tdsrv start --read-only` again. Don't run `init` again.
3. Open the new DMG and drag Tasty Desk to Applications, over the old one.
4. Run `tdsrv status` and check that `readOnly` still says `on`.

From 0.1.0 or an edge build, follow *Upgrading* in the [0.2.0 notes](https://github.com/wynn-dev/tasty-desk/releases/tag/v0.2.0) with these files.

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

**Mac app:** open `Tasty-Desk-0.2.1-arm64.dmg` (Apple silicon) or `Tasty-Desk-0.2.1-x64.dmg` (Intel) and drag Tasty Desk to Applications. Run `tdsrv pair` on the server and paste its link into the app's **Server** dialog.

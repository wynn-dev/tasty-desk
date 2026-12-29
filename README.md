<img src="assets/icon.svg" width="64" height="64" alt="">

# Tasty Desk

A fast, multi-monitor trading desk for [tastytrade](https://tastytrade.com). You can trade stocks, ETFs, options (single-leg and spreads) and futures. It has live quotes, charts, option chains with Greeks, time & sales, positions and orders. It is meant for personal use with your own account. Not affiliated with tastytrade, Inc. Trading involves risk.

tastytrade's [API terms](https://assets.tastyworks.com/production/documents/USA/open_api_terms_and_conditions.pdf) cover using your own account with your own software; anyone else needs tastytrade's approval.

> **Status: order sending is not release-ready yet.** An independent review of the order flow is still open (cross-account cancel reuse, keyboard send from the ticket, cancel/fill reconciliation and more). Until a release says otherwise, keep every device at the default `read` + `preview` permissions (do **not** run `tdsrv devices grant … trade`) and use Tasty Desk for market data, charts, analysis and order *review* only.

Tasty Desk has two parts:

- **`tdsrv`, the server.** You run it yourself, on a home server, a VPS or your Mac. It holds the tastytrade login and does all the work: one shared market-data stream, the account stream, orders, the agent (MCP) endpoint, and heavier analysis ("jobs").
- **Clients.** The desktop app (macOS) and the iPhone app (laid out for the iPhone Duo; see [apps/mobile](apps/mobile/README.md)). They pair with your server and hold no brokerage secrets.

## Architecture

```
                      tastytrade
        REST (OAuth)  │   DXLink   │  account streamer
                      ▼            ▼
┌──────────────────────── tdsrv (Bun, one binary) ────────────────────────┐
│ session: brokerage + order guards, read-only     jobs: worker threads   │
│ one DXLink hub → per-connection fan-out          SQLite: devices, audit,│
│ device pairing + P-256 challenge auth                    secrets, candles│
│ /v1/ws  client protocol (JSON RPC + binary quotes)                      │
│ /mcp    agents (bearer token, approvals pushed to your devices)         │
└──────────────┬──────────────────────────────────────┬───────────────────┘
               │ wss:// (or http on loopback / LAN    │ https:// POST /mcp
               │ / tailnet when you allow it)         │
      ┌────────┴─────────┐                   ┌────────┴────────┐
      │ Desktop (Electron)│  iPhone (One)    │ AI agent         │
      │ main: TastyDesk-  │                  │ (Claude Code, …) │
      │ Client, per-window│                  └─────────────────┘
      │ fan-out           │
      │ renderers: panels │
      └───────────────────┘
```

The repository is a pnpm workspace:

| Path | What |
| --- | --- |
| `packages/core` | Platform-agnostic tastytrade client: REST with OAuth refresh, DXLink, account streamer, symbols, account store, orders and tick tables, the packed quote codec, shared types. Standard `fetch` / `WebSocket` only, so it runs on Node, Bun, Electron and iOS. |
| `packages/protocol` | The client ↔ server wire protocol: types, codecs, device crypto, pairing links, and `TastyDeskClient`, the SDK both apps use. Spec: [`apps/server/PROTOCOL.md`](apps/server/PROTOCOL.md). |
| `apps/server` | `tdsrv` (Bun). Builds to single-file binaries for linux-x64, linux-arm64 and darwin-arm64. |
| `apps/desktop` | The Electron app, now a thin client. |
| `apps/mobile` | The iPhone / iPad app (One 3.18): Secure Enclave keys, Face ID / Touch ID order confirmation, iPhone Duo layouts. Built with the One CLI; see its README. |

## Install the server

Download `tdsrv` for your platform from the [latest server release](https://github.com/wynn-dev/tasty-desk/releases/latest). Check it against `SHA256SUMS`, put it on your `PATH` and make it executable. The release lists the library licences in `tdsrv-THIRD-PARTY-NOTICES.txt`.

On Linux (on arm64 take `tdsrv-linux-arm64`):

```bash
sudo install -m 755 tdsrv-linux-x64 /usr/local/bin/tdsrv
tdsrv version
```

On a Mac, where a new one does not have `/usr/local/bin` yet:

```bash
sudo mkdir -p /usr/local/bin
sudo install -m 755 tdsrv-darwin-arm64 /usr/local/bin/tdsrv
tdsrv version
```

Every command takes `--config <dir>`. The default is `~/.config/tdsrv` on Linux (`/etc/tdsrv` as root) and `~/Library/Application Support/tdsrv` on macOS. `TDSRV_HOME` also sets it.

### 1. Set up and log in

Run `init` once. For another device to connect, use one of the `init` commands in step 2 **instead** of the loopback example below. For a system-wide Linux service, use the separate setup in step 3.

```bash
tdsrv init --env production --read-only
tdsrv login
tdsrv doctor
```

For the sandbox, replace `production` with `sandbox`. `tdsrv login` asks for the client secret and refresh token without displaying them. `tdsrv doctor` checks your files, TLS, the connection to tastytrade and your clock.

To get the tastytrade credentials: on my.tastytrade.com go to **Manage → My Profile → API → OAuth Applications**, create an app with scopes `read` and `trade`, and save the client secret. Then **Manage → Create Grant** gives you a refresh token. `tdsrv login` checks them by refreshing a token before it saves anything. Non-interactive: `tdsrv login --secret-file F --refresh-file F`.

To try it without an account, use `--env simulator` instead of `--env production` and skip `login`. The simulator is a synthetic market that speaks the real tastytrade protocols. Simulator orders, fills and positions start over at every server start, while pairings, watchlists, drawings and price alerts stay. `tdsrv start --simulator` runs the simulator from an existing config; it still needs `init` first.

The simulator never shares anything with your live server. It keeps its own devices, agent settings, token, read-only switch and orders in `simulator/` inside the data folder, so pair with it separately: `tdsrv pair --simulator`. `devices`, `status` and `doctor` take the same flag, and each says which server it used. To run both at once, give the simulator another port: `tdsrv start --simulator --port 7421`.

One server runs per data folder. A second `tdsrv start` stops with a message that names the one already running.

The server keeps 8 MB of the disk for itself in `disk-reserve` in the data folder, so that cancels can still be saved and sent when the disk is full. New orders and changes are refused until there is room again. Both apps warn below 500 MB. Don't delete the file: it is all that keeps cancels working then. On a disk with snapshots, such as a Mac with local Time Machine snapshots, the space it gives up may not come free: if a cancel is refused because the disk is full, cancel the order in tastytrade's own app.

**Devices stay paired when upgrading from 0.2.0, 0.2.1 or 0.2.2.**

*Only for older folders shared by the simulator and live server*, stop the old server before starting the new version, then [pair each device again](#pair-a-device) with its own server. The old data doesn't say which devices and agents were allowed only in the simulator, so the first time the folder is used for live, its devices, pairing codes, agent token and agent settings are removed. Your orders, tastytrade login, watchlists, drawings and the read-only switch stay; check read-only once, as it may have been changed in the simulator. The server's start output and the app say this too. The simulator starts with an empty folder.

### 2. Choose how clients reach it

Pick one. The server refuses to serve plain HTTP anywhere but loopback unless you say so.

**A. Private network: Tailscale or LAN.** Simplest. Bind to the machine's tailnet (100.x) or LAN address and allow HTTP there:

```bash
tdsrv init --env production --read-only --host 100.101.102.103 --allow-private-http
```

Tailscale encrypts traffic between your devices, so HTTP over the tailnet is fine. On a plain LAN anyone on the network can read the traffic; prefer TLS there (option B with a self-signed certificate works on a LAN too).

**B. Public, with TLS.** To let `tdsrv` terminate TLS, use a certificate from your CA, Let's Encrypt or `tailscale cert`, or make a self-signed one with the first command below.

```bash
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 825 \
  -keyout key.pem -out cert.pem -subj /CN=desk.example.com -addext "subjectAltName=DNS:desk.example.com"
chmod 600 key.pem
tdsrv init --env production --read-only --host 0.0.0.0 --tls-cert cert.pem --tls-key key.pem \
  --public-url https://desk.example.com:7420
```

With a self-signed certificate, `tdsrv pair` puts the certificate's SHA-256 in the pairing link and the client **pins** it.

Or put it behind a **reverse proxy** (Caddy, nginx, Traefik) that terminates TLS, and keep `tdsrv` on loopback:

```bash
tdsrv init --env production --read-only --host 127.0.0.1 --port 7420 --trust-proxy --public-url https://desk.example.com
```

`--trust-proxy` makes `tdsrv` honor `X-Forwarded-For` only from the addresses in `proxy.trustedProxies` (loopback by default); it is used for per-IP rate limits and logs. The proxy must pass WebSocket upgrades on `/v1/ws`. Caddy, for example:

```
desk.example.com {
  reverse_proxy 127.0.0.1:7420
}
```

Anything else (0.0.0.0 or a public address without TLS) needs `--insecure`, and the server prints a loud warning every start. Don't.

### 3. Run it

Run `tdsrv start --read-only` in the foreground (Ctrl-C to stop), or install a background service, not both. On Linux, use systemd 240 or newer. To start a user service at boot and keep it running after logout, run `sudo loginctl enable-linger "$USER"`.

```bash
tdsrv service install -- --read-only
tdsrv service status
tdsrv status
tdsrv service logs
```

This installs a systemd user unit on Linux or a launchd agent on macOS. `tdsrv status` shows the effective mode, URL and device count. Press Ctrl-C to stop following the logs.

Use `tdsrv service stop`, `start` or `restart` to manage it. `tdsrv service uninstall` stops and removes the service but keeps your config, key, paired devices and data. New service installs lock the server in read-only mode. Restarting an existing service keeps its settings.

#### Updating Tasty Desk

Starting with 0.2.7, the Mac app installs updates when you quit and a server running as a user service updates on weekends. To update both sooner, choose **Update → Update both** on a Mac that already has trade permission. With read-only permissions, run `tdsrv update` on the server and quit the Mac app once its download is ready.

Update the [iPhone app](apps/mobile/README.md#release-testflight) in TestFlight.

#### Upgrading by hand

From 0.2.6 or earlier, update the Mac app and server by hand once. [Download the latest Mac app](https://github.com/wynn-dev/tasty-desk/releases/latest), quit Tasty Desk and replace your copy in Applications.

Keep the same account, config and data folder. Skip login and pairing. If you use a custom config, pass `--config <dir>` to each command. Check the running server before and after the upgrade.

- **User service on 0.2.6 or earlier** — Run the [one-time upgrade](#one-time-upgrade-for-a-user-service). It restarts the server for you.
- **System-wide or started by hand** — Update by hand every time. Verify the new download, repeat the `sudo install` command above and restart as shown below. Stop a foreground server before replacing it.

| Setup | Restart | Checks before and after |
| --- | --- | --- |
| User service | `tdsrv service restart` | `tdsrv service status`, `tdsrv status`, `tdsrv doctor` |
| System-wide Linux | `sudo tdsrv service restart` | `sudo tdsrv service status`, `sudo -u tdsrv tdsrv status --config /etc/tdsrv`, `sudo -u tdsrv tdsrv doctor --config /etc/tdsrv` |
| Foreground | Stop with Ctrl-C before replacing the binary, then run `tdsrv start --read-only` | `tdsrv status` and `tdsrv doctor` in another terminal |

Look for the expected environment and folder, `server running` with a PID and `readOnly on`. If the state is unknown, check again once the server answers. If it's off, stop the service with `tdsrv service stop` (system-wide, `sudo tdsrv service stop`) or press Ctrl-C in the foreground. Set `"readOnly": true` in the same `config.json`, restart and check again before connecting.

Skip `init` on upgrades. `init --force` rebuilds the config from defaults plus the options you give it. It keeps the server ID and reuses the data path unless you specify another one. Only `--no-read-only` clears an existing config lock; a read-only switch set in an app stays on, and `init` says so. It leaves service flags alone, and says when it put the address, port or name back to the default.

From 0.2.2 or 0.2.1, you can update the desktop app or server first. From 0.2.0, update both. A 0.2.0 app cannot cancel orders through the latest server, nor can the latest app cancel orders through a 0.2.0 server.

`config.json` holds everything `init` sets plus limits (`limits.authPerMinute`, `limits.orderActionsPerMinute`), `readOnly` and `autoUpdate`. Edit it and restart.

**Updates.** A server that runs as a user service updates itself. It looks for a new [release](https://github.com/wynn-dev/tasty-desk/releases/latest) every four hours, checks that it is signed with the project's key and downloads it. It installs it at the weekend, while US stock and futures markets are both closed (Friday 8:05 PM to Sunday 5:45 PM ET) and no order, change, cancel or open review is in the way. So a new version can be ready for days before it is installed by itself; `tdsrv update` or Update in the app installs it right away. The server is then away for a few seconds. Login, paired devices, permissions, settings, alerts and history stay. If the new version doesn't show within 90 seconds that it works, the old one and its database are put back, and that version isn't tried again by itself.

- `tdsrv update` installs a new version now, also while markets are open. `tdsrv update --check` only looks. The desktop app has a button for it, for devices with the `trade` permission. Either way it waits for orders that are on their way. Orders that were reviewed and not sent need a new review afterwards.
- An order whose answer was lost holds every update back until it is found, or for 24 hours at most.
- `"autoUpdate": false` in `config.json` (then restart) turns the automatic part off.
- `tdsrv version`, `tdsrv doctor` and the log say what the last update did, or why there can't be one and what to do.
- A server in the foreground only says that there is a new version. A system-wide service belongs to root and doesn't update itself: `sudo tdsrv update && sudo tdsrv service restart`.

#### One-time upgrade for a user service

For a service installed with `tdsrv service install` on 0.2.6 or earlier, run this as the user who runs the service. Wait until no order, change or cancel is being sent. You need Linux (x64 or arm64) or an Apple silicon Mac, the installed `tdsrv` on your `PATH`, `curl`, access to GitHub and `sudo` for the link in `/usr/local/bin`. For custom folders, see below before running it.

The installed `tdsrv` checks the latest download’s signature, version and checksum. The new program goes in your data folder so it can update itself. The service restarts with the same settings and start flags. The last command replaces `/usr/local/bin/tdsrv` with a link to the new program.

```bash
(
case "$(uname -sm)" in
  Darwin*) f=tdsrv-darwin-arm64 p="$HOME/Library/Application Support/tdsrv/data/bin/tdsrv" ;;
  *aarch64) f=tdsrv-linux-arm64 p="$HOME/.local/share/tdsrv/bin/tdsrv" ;;
  *) f=tdsrv-linux-x64 p="$HOME/.local/share/tdsrv/bin/tdsrv" ;;
esac
u=https://github.com/wynn-dev/tasty-desk/releases/latest/download
cd "$(mktemp -d)" && curl -fL -O $u/$f -O $u/SHA256SUMS -O $u/SHA256SUMS.sig &&
BUN_BE_BUN=1 tdsrv -e '
  const { createHash, createPublicKey, verify } = require("crypto"), read = require("fs").readFileSync
  const [file, now] = process.argv.slice(-2), sums = read("SHA256SUMS"), [first, ...list] = String(sums).split("\n")
  const key = createPublicKey({ key: Buffer.from("MCowBQYDK2VwAyEAL2Ey30BLCnjntXKzRaft+LIjZQc/22FcskJ4+4NfBXo=", "base64"), format: "der", type: "spki" })
  const version = /^# Tasty Desk (\d+\.\d+\.\d+)$/.exec(first)?.[1]
  const ok = verify(null, sums, key, Buffer.from(String(read("SHA256SUMS.sig")), "base64")) && version && Bun.semver.order(version, now) > 0 &&
    list.includes(createHash("sha256").update(read(file)).digest("hex") + "  " + file)
  console.log(ok ? "Signed by the project: version " + version : "Not a newer version signed by the project. Nothing was changed.")
  process.exit(ok ? 0 : 1)
' $f "$(tdsrv --version)" &&
chmod +x $f && ./$f service install && test -x "$p" && sudo ln -sf "$p" /usr/local/bin/tdsrv
)
```

For a custom config or data folder, replace the line starting with `chmod` with `chmod +x $f && ./$f service install --config "/path/to/config"`. Use your existing config directory. Then run the `ln` command it prints.

#### Optional system-wide Linux service

On a fresh host, use a dedicated account instead of the user setup. Root manages the unit and config; the service account owns the key and data. This example starts a loopback simulator; add your network options to `init` if needed.

```bash
sudo useradd --system --user-group --home-dir /var/lib/tdsrv --shell /usr/sbin/nologin tdsrv
sudo tdsrv init --env simulator --read-only
sudo chgrp tdsrv /etc/tdsrv /etc/tdsrv/config.json
sudo chmod 710 /etc/tdsrv
sudo chmod 640 /etc/tdsrv/config.json
sudo chown -R tdsrv:tdsrv /etc/tdsrv/master.key /var/lib/tdsrv
sudo -u tdsrv tdsrv doctor --config /etc/tdsrv
sudo tdsrv service install --system --user-name tdsrv -- --read-only
sudo chgrp tdsrv /etc/tdsrv/service.json
sudo chmod 640 /etc/tdsrv/service.json
sudo tdsrv service status
sudo -u tdsrv tdsrv status --config /etc/tdsrv
```

For this setup, use `sudo tdsrv service …` for service commands and run other commands as the service account with `--config /etc/tdsrv`.

## Pair a device

For a new device, choose the command for your setup. Add `--simulator` for a simulator running alongside the configured server.

```bash
tdsrv pair
```

For the system-wide Linux service, use this instead.

```bash
sudo -u tdsrv tdsrv pair --config /etc/tdsrv
```

It prints a QR code, a one-time code like `7KQ2M-9XD4P` (10 minutes, single use) and a `tastydesk://pair?...` link. In the desktop app, open **Settings → Connection** (or click the badge at the bottom left), paste the link (or enter the URL and code), and click **Pair**.

The app makes a P-256 key pair, keeps the private key encrypted with the macOS keychain, and registers the public key with the code. After that it authenticates every connection by signing a fresh challenge from the server.

On the iPhone, scan the QR code with the Camera app (it opens `tastydesk://pair…`: the app shows the server's address and name, and pairs when you tap **Pair**) or paste the link. A link opened while the iPhone is paired changes nothing, and is not kept: unpair in Settings first. The device key lives in the Secure Enclave. A second, biometric trade key is registered with one Face ID / Touch ID prompt. The server accepts an order, change or cancel from an iPhone only when that key signed it, and refuses them all until it is set up. The same goes for giving an agent or a device more trading power. If you delete the iPhone app and install it again, pair it again: it is then a new device with new keys, so revoke the old one.

```bash
tdsrv devices list
tdsrv devices grant dev_8f3a… trade
tdsrv devices deny dev_8f3a… trade
tdsrv devices revoke dev_8f3a…
tdsrv devices trade-key-reset dev_8f3a…
```

Permission changes apply to live connections at once. Revoking a device drops its connections within half a second. `trade-key-reset` forgets an iPhone’s Face ID or Touch ID trade key. The iPhone cannot trade until it sets up a new one.

Revoking a device does not change the agent token. If the device was an `admin` it may have copied it, so `revoke` and the app's agent settings say so and offer a new one. It is never replaced unasked, because that also cuts off your own agents; without a prompt, add `--regenerate-agent-token`.

Permissions:

| Permission | Allows |
| --- | --- |
| `read` | quotes, charts, chains, account, positions, orders, jobs |
| `preview` | order dry-runs (Review) |
| `trade` | send orders and brackets, choose the account, approve agent orders |
| `modify` | change and cancel orders, approve agent changes and cancels |
| `admin` | manage devices, agent (MCP) settings and token, turn read-only off |

New devices get `read` and `preview`. `admin` does not imply `trade`. Giving a device `trade` with `tdsrv pair` or `tdsrv devices grant` also gives it `modify`, so it can cancel what it sends. A device that was given `trade` alone before keeps exactly that until you grant it `modify`; the iPhone app says so in Orders and Settings, with the command.

## Install the desktop app

Download the signed and notarized `.dmg` from the [latest Mac release](https://github.com/wynn-dev/tasty-desk/releases/latest). Choose `arm64` for Apple silicon or `x64` for Intel.

On a Mac with pnpm or Corepack, run `apps/desktop/scripts/release-mac.sh` from a clean checkout of a commit on `origin/main` whose GitHub checks are green. The script header lists the signing variables for either a temporary keychain or an existing login identity. It leaves verified, versioned Apple silicon and Intel DMGs and ZIPs in `apps/desktop/dist/` without publishing them. [RELEASE_NOTES.md](RELEASE_NOTES.md) is the text of the next release.

**Sign every release.** Servers and Mac apps install only what the project's key signed. Create the release as a draft. When all its files and their `SHA256SUMS` are in one folder, run this on your own computer (never in GitHub Actions), with the key in `TDSRV_RELEASE_KEY_B64`.

`bun apps/server/scripts/sign-release.ts <folder> <version>` puts the version into `SHA256SUMS` and writes `SHA256SUMS.sig`. Upload both with the other files, then publish. Changing a file afterwards means signing again. The Mac ZIPs keep the names `release-mac.sh` gives them.

**Updates.** A notarized release looks for a newer one shortly after it starts and every four hours, and downloads it in the background. The status bar then shows **Update**, also when the server has something newer, which by itself waits for the weekend. It opens **Settings → Updates**, for both: what runs, what comes and how it stands. **Update both** has the server update itself first, waits until it is back, then installs the new app and restarts it; if the server goes back to its old version, the app stays as it is and can be updated alone. Tasty Desk never restarts by itself: a downloaded version is otherwise installed when you quit it. It asks first while an order is being sent or a ticket holds input that was not. If a newer version cannot be installed until you do something about it, **Update** says so and what to do. **Tasty Desk → Check for Updates…** looks at once and opens **Settings → Updates**, which says what came of it. **Update automatically** there, under **Mac app**, turns the app's looking by itself on or off. With it off, opening **Update** only shows what there is: the app is downloaded once you press **Update** or check from the menu, and the server can be updated without it. For a server that cannot update itself yet, it shows the command to run there.

Only a finished release with a higher version counts, and the app is installed only if the release's signed checksums name exactly that file and Apple's signature is of the same developer. It asks GitHub alone and sends nothing about you. Tasty Desk has to be in your Applications folder. Edge and development builds do not update themselves.

On first start it opens **Settings → Connection** to pair. It needs a server; there is no direct-to-tastytrade mode any more.

## Security model

- **No brokerage secrets on clients.** The tastytrade client secret and refresh token live only on the server, encrypted with AES-256-GCM. The 32-byte master key comes from `TDSRV_MASTER_KEY` (base64 or hex), `TDSRV_MASTER_KEY_FILE`, or `<config>/master.key` (created by `init`, mode 0600). We chose a key file over an OS keyring because a server started by systemd or launchd at boot usually has no unlocked keyring; keep the key out of backups of the data directory. `tdsrv` refuses a key file other users can read. Config and data directories are 0700, secret files 0600.
- **Devices** authenticate with ECDSA P-256 keys: the server stores only public keys and signs nothing; clients sign a per-connection nonce bound to the server id, the purpose and, where known, the TLS certificate they saw. A server with built-in TLS rejects a client that saw a different certificate, so a relayed signature is useless. Pairing codes are stored hashed, expire, work once, and lock after 20 wrong tries. Auth and pairing are rate limited per IP.
- **Permissions** are checked on the server for every call, and again right before an order is sent. Placements and changes are rate limited per device (30 a minute by default); cancels have their own budget (120). Every submit, change and cancel is written to the audit log with the device id (`audit` table in `tdsrv.db`); an audit-log failure never changes an order's result.
- **Order safety** (server-side; details in [PROTOCOL.md](apps/server/PROTOCOL.md#order-intents)):
  - **Every order names its account.** There is no server-wide "selected account": which account a device shows is that device's view state. The server checks the account is on the login and keeps tastytrade's `authority-level`; it refuses to send for an account the login cannot trade.
  - **What you review is what is sent.** Review stores the exact tastytrade request (aliases resolved, external identifier `td-<intentId>`) with its dry-run, for 2 minutes. Send submits that stored request by id; nothing is rebuilt. Dry-run is required for orders, brackets and changes. Review-and-send in one action exists only in the simulator and sandbox.
  - **A close only closes.** Review says what each leg does to your position (opens, adds, reduces, closes or reverses). An order that takes from a position is sent only while the position is still the one reviewed, so a close that comes too late is refused instead of opening the opposite side. A fill in the moment between that check and tastytrade's can still get past it.
  - **At most once.** A durable claim in SQLite (`synchronous=FULL`) lets exactly one caller send an intent. Repeats (double clicks, retries after a dropped reply, other devices) get the stored outcome. Mutations are never retried at the HTTP level either: no retry after a 401, no redirects followed.
  - **Unknown is unknown.** If tastytrade's answer is lost (timeout, 5xx, crash mid-send), the order is never resent. The server reconciles from the account stream and every page of the order lists, shows a persistent warning (order, last check, Recheck) until there is evidence, and raises an alarm if a result it got could not be saved. Dismissing an order's warning asks first, and hides it on that device only; unresolved intents are never dropped, however old. A cancel counts as done only when tastytrade shows the order Cancel Requested or Cancelled; an order that filled before the cancel took effect is reported as such, never as a successful cancel.
- **Quotes for valuation** must be live: from the current DXLink connection with a real-time (not delayed) entitlement, executable side only (ask to buy, bid to sell), with an exchange timestamp at most 5 s old, from a book that is not crossed. A disconnect clears bid/ask everywhere. On the desktop, quotes and positions from the startup cache are shown but never price or size an order.
- **Read-only.** Any device can turn it on; only an `admin` device can turn it off. `readOnly: true` in `config.json`, `tdsrv start --read-only` or `TASTY_FORCE_READONLY=1` lock it on: no client can switch it off. Review (dry-run) still works. It blocks agents too.
- **Network.** HTTP only on loopback, or on a private/tailnet address with `--allow-private-http`; TLS (built-in or via a proxy) otherwise. On a loopback listener the server checks the `Host` header (DNS rebinding); browsers from other origins are refused. Frames are capped at 1 MiB, slow clients cannot grow server memory (see PROTOCOL.md).
- **What the audit log does not contain:** tokens, secrets or signatures.
- **App lock (desktop).** Touch ID at launch, when the Mac sleeps or locks its screen, and after 5 minutes without keyboard or mouse input (**Settings → Lock & Touch ID**: 1–60 minutes, sleep/screen-lock only, or off). macOS offers your account password when Touch ID is unavailable; a Mac with neither cannot send live or sandbox orders (only simulator ones). While locked, the window shows a lock screen and nothing of the account; quotes keep streaming behind it so unlocking is instant. Sending, changing or cancelling an order, and approving an agent's order, asks for Touch ID again: every time (default) or once per unlock. Each prompt is for exactly one action (Cancel all asks once, listing every order); prompts never share an answer, and locking the app voids any authorization still in progress or waiting its turn (a send that is retrying after a reconnect stops). Only a check that succeeded counts: a Mac that cannot check shows the desk but gets no standing permission to send. While locked, no protection setting changes. Turning off or relaxing the app lock, turning off the server's read-only mode, and letting agents trade without your approval each ask for Touch ID, and changing the lock settings ends any earlier once-per-unlock permission. This is enforced in the app's main process, not in the window. The device stays paired until you revoke it; you never type a password or a brokerage credential into the app.
- **Startup cache (desktop).** To paint the last desk instantly, the app keeps what its windows last showed (account line, positions, orders, quotes, recent bars, chart drawings) and your watchlists in `cache.json` (mode 0600) in its data folder. It holds no credentials or keys; FileVault protects it at rest.

## Using it

- **Panels:** Watchlist, Chart, Option Chain, Order Ticket, Positions, Orders, Account, Time & Sales, Volatility Surface. Add panels with the `+` on any tab strip; a new chart starts as a copy of the one beside it. The **Panels** menu (⌘1–⌘9) goes to a panel, and adds it only if there is none. Drag tabs to split or stack them. Double-click a tab, or press ⌥↩, to fill the window with that panel; the same again puts the others back, as does an order put in the ticket. ⌘W closes a tab, and the window with its last one; ⇧⌘T brings back what was closed last, with its settings.
- **Settings** (⌘, or the gear in the status bar) holds every option in one place: look and text size, connection and pairing, app lock, read-only mode and sound, agents, updates and the list of shortcuts.
- **Keyboard:** click a panel and type: the letters go into its symbol box, Enter takes the highlighted symbol and Esc puts the old one back. ⌘J selects the ticket's quantity. **Help → Keyboard Shortcuts** (⌘/) lists every shortcut.
- **Positions:** by default, **Value** follows **Qty** and shows the market value in dollars. Shorts have a negative value and futures show a dash. Click a header to sort by it: largest first, then smallest, then A to Z again. An underlying with several positions has a line with its total value, open P/L, day P/L and delta; click it (or press ← and →) to fold and open it, or use **Fold all**. ⌘F finds a position, and a line below the list says so for as long as it leaves any out. ↑ and ↓ go through the list and take the linked panels along. With a sort by price or P/L the rows change places only while neither the pointer nor the keyboard is in the list. Where not every column fits, a number above the Close buttons (**+3 ›**) says how many more there are to the right; click it to see them.
- **Multi-monitor:** `⧉` moves a panel into its own window, which you can drag to any display; there the same button moves it back. Window positions and dock layouts are saved **per monitor arrangement**. When you dock the laptop or plug in the same screens again, your layout comes back, with the panels and windows closed since. Panels that are still open keep what they show, and an open order ticket and windows opened since always stay open.
- **Link colors:** panels that share a color follow the same symbol. Click a watchlist row and the red chart, chain, ticket and T&S panels all switch to it.
- **Watchlists** are kept **on your server**: the desktop and the iPhone show the same ones, and a change on one shows on the others at once. Without the server you see the last lists but cannot change them. The lists a desktop kept before this version are added to the server's the first time it connects (lists of the same name become one). **Import** adds your tastytrade watchlists. Click a heading to sort by it (largest, smallest, your own order again). In your own order, drag a row, or press ⌥↑ or ⌥↓, to move a symbol. ⌘Z takes back a removal, a move or an addition while the watchlist is selected.
- **Price alerts:** the bell in the status bar lists them, the bell in the watchlist sets one on its symbol, **Price alert…** in the right-click menu of a row in the watchlist, Positions or Orders sets one on that row's contract, and the bell beside a chart's price axis (or **⌥A**, or a right-click there) sets one at that price; drag its line to move it. Your server watches the last trade, also while the Mac sleeps, and each alert is said once: in the status bar, with a sound, and as a notification when the app is in the background. One that was reached while the app was closed is told when it connects, with the time. Stocks and options count regular trading hours only. An alert never touches an order.
- **Orders:**
  - Every order is dry-run first. The review shows exactly what will be sent (legs, price, account, environment), the buying-power effect, fees and any warnings, and you then send it. Any edit (or switching accounts) clears the review. **Enter** in the quantity or price field reviews and never sends; send with the **Send** button or **⌘↵**. After a send the ticket stays on that order (whatever its outcome) until you click **New order** or change it, so repeated keys never send it again.
  - The account selector in the status bar only changes what this device shows; each order carries its account.
  - A new order starts with the size of the last order of its kind you sent from a ticket that opened a position, marked **as last sent** beside Quantity; until there is one, with 1. Stocks and stock options each have one size. Every futures product has its own, and so do the options on it: after 10 /MES, a first /ES order still starts at 1. Time in force always starts at Day. The simulator, the sandbox and the live account each remember their own. **↑** and **↓** move a price by one tick and the quantity by one; with **Shift** by ten.
  - Option chains are part of the order flow. Click a bid to sell or an ask to buy, and the trade is staged in the ticket with the same color. Shift-click adds legs to build spreads.
  - Brackets are sent as OTOCO orders: a single-leg entry that opens a position, plus a take-profit/stop-loss OCO pair that closes it. The ticket and the review say what each exit would make or lose, in dollars and percent of the entry price, before fees.
  - In the Orders panel, click a working order's price to change it (reviewed, then **Send change**). Partially filled orders cannot be changed: cancel and re-enter. A changed order leaves Working once tastytrade has taken on the new one, even if the report that the old one ended comes late; **All** then says that its end is not reported yet. Every cancel is reviewed by the server first: the dialog lists each order it ends, and only those are cancelled. If an order changed or joined in the meantime nothing is sent and you see the new list. **Cancel all** does this once for every order or bracket, and reports failures, unknown outcomes and fills-before-cancel separately. A reviewed change shows its exact price, account and environment next to **Send change**, and is dropped if the order changes first. Orders whose outcome is unknown are listed at the top with **Recheck** and **Dismiss**.
  - Read-only mode (**Settings → Orders & alerts**) blocks sending, changing and cancelling; Review still works.
- **Charts** run on the in-house engine ([`packages/charts`](packages/charts/README.md)): candles, hollow, Heikin Ashi, bars, line, area and baseline; 18 indicators with parameters; 17 drawing tools on the left rail (click the small corner of a tool for its group); magnet; log, percent and auto scales; one compare symbol; 1m to monthly; **ETH** shows extended hours.
  - Keyboard: <kbd>Esc</kbd> drops the tool or the selection, <kbd>Delete</kbd> removes the selected drawing, <kbd>⌥H</kbd> / <kbd>⌥J</kbd> / <kbd>⌥V</kbd> put a horizontal line, horizontal ray or vertical line at the crosshair, <kbd>⌥T</kbd> / <kbd>⌥F</kbd> / <kbd>⌥R</kbd> pick the trend line, fib retracement or rectangle. <kbd>←</kbd> <kbd>→</kbd> scroll, <kbd>↑</kbd> <kbd>↓</kbd> zoom, and <kbd>End</kbd> or the » in the corner goes back to the latest bar.
  - <kbd>⌘Z</kbd> and <kbd>⇧⌘Z</kbd> take back and redo drawings while the chart is selected, until you change its symbol. They never touch orders. In a text field they are about its text.
  - Charts with the same link color and symbol in one window share the crosshair.
  - Your positions show as average-price lines and working orders as lines. Drag an order's line to change its price, or click its × to cancel. Where several orders are drawn at one spot you are asked which one. Both ask you to confirm (and for Touch ID), and need the `modify` permission and a writable server.
  - Drawings belong to the symbol and sync live between desktop and iPhone. Indicators, series type and scale belong to the chart: they stay when its symbol changes, and an added chart copies the one beside it, or without one starts with the last ones used. The iPhone keeps its own chart settings.
- **Startup:** the app opens on your last desk at once, from its cache, with the numbers dimmed and a **CACHED** badge until the server connects. A new desk opens with the first symbol of your first watchlist.
- **Status bar:** the badge shows the server's market (SIMULATOR, SANDBOX, LIVE) or OFFLINE / NOT PAIRED, and opens **Settings → Connection**; the dots show the link to the server, tastytrade's API, quotes and the account stream. **Reconnect** beside OFFLINE tries again at once; the app also tries by itself. The middle says what came of every order, change and cancel you sent: what worked fades, anything else stays until you dismiss it. Click it to see them all; nothing on the desk moves for it. The padlock (⇧⌘L) locks the app.

## Agent access (MCP)

The server can expose an [MCP](https://modelcontextprotocol.io) endpoint so AI agents (Claude Code and others) can read market and account data and, if you allow it, trade. It is **off by default**, and only `admin` devices can change it.

**Turn it on:** in the app open **Settings → Agents** and tick **Allow agent access**. The endpoint is `<server URL>/mcp`. **Copy Claude Code command** puts this on the clipboard:

```bash
claude mcp add --transport http tasty-desk https://desk.example.com/mcp --header "Authorization: Bearer <token>"
```

The token is stored encrypted on the server. The app's window only shows its last four characters; copying goes from the server straight to the clipboard and is audited. **Regenerate** stops the old token at once. While agent access is off, `/mcp` answers 404.

**Permissions** (each a separate switch):

| Permission | Tools | Default |
| --- | --- | --- |
| Market data | `search_symbols`, `get_quotes` (up to 50), `get_option_chain` | on |
| Account | `get_accounts`, `get_balances` (with what positions closed today realized), `get_positions` (with marks) | on |
| Orders | `get_orders` (working / today), `get_intent`, `list_intents` | on |
| Preview orders | `preview_order` (dry run; returns an `intentId`; nothing is sent) | on |
| Place orders | `place_order {intentId, accountNumber}` (single, multi-leg, bracket) | **off** |
| Change and cancel | `preview_replace` + `replace_order {intentId, accountNumber}`, `cancel_order {accountNumber, orderId\|complexOrderId, requestId}` | **off** |

**Accounts:** agents see and use only the accounts you tick in **Settings → Agents** (none by default). Every account tool and order takes an `accountNumber`.

**Flow:** `preview_order` stores the exact request and returns `intentId`; `place_order` sends exactly that, at most once. Calling `place_order` again with the same `intentId` (for example after a dropped reply) returns the outcome and never sends twice; `cancel_order` is idempotent on `requestId`. An `unknown` outcome is never resent; follow it with `get_intent`.

**Guards for agent orders:**

- **Approval:** each agent order, change and cancel pops up on your connected devices that hold `trade` (orders) or `modify` (changes, cancels), with the exact reviewed request, account and environment. The approval is bound to that intent. The first answer wins. No device online, no answer within 60 seconds, or every asked device disconnecting means **rejected**. Right before sending, the server checks again that the approving device still exists and holds the permission. On by default.
- **Net premium cap** (was "max order value"): refused above this amount ($1,000 by default): |net price per spread unit| × units (gcd of leg quantities) × multiplier, with one shared pricing model. An order is valued at the price on it, or at the market's when it can fill there right away: a market order, a sell limit below the bid, a buy stop whose trigger is below the ask, and a spread whose limit is at or through the market are valued at a fresh ask (buys) and bid (sells) from the live feed, at review and again after approval. For these a stale or missing quote means no order, so outside market hours an agent cannot send them. A buy at a limit is valued at its limit and a sell stop at its trigger, without a quote. The approval shows this value. A bracket's exits are each held to the cap too, at their limit or stop price; the stop-loss of a short entry buys, so it is valued at the ask when its trigger is below it. If the feed gives a quote no exchange time, it counts for these orders while it arrived no more than 5 s ago; a market order still needs the exchange time. Legs with different multipliers are refused. **This is not a risk limit**: it does not bound the risk of short options, or what a stop or market order fills at later.
- **Instrument types:** only the types you tick (equities by default), for orders, changes and cancels. An order whose type is unknown is left alone.
- **Rate limit:** at most 10 agent order actions per minute (you can change it): orders, changes and cancels together. Requests for your approval are held to the same number per minute, and at most 3 can be waiting for you at once; an agent that asks for more is refused at once and told why. Your own actions do not count.
- **Read-only** blocks agents too. Agent orders go through the same order engine as yours (frozen request, at-most-once dispatch, reconciliation). Intents are bound to the agent token: after **Regenerate**, older intents cannot be sent.
- Every tool call is audited (time, tool, arguments, outcome; never the token). The last 20 show in **Settings → Agents**.

## Server CLI

```
tdsrv init        create config, data dir and master key   --env --host --port --tls-cert --tls-key
                  --allow-private-http --public-url --trust-proxy --name --read-only | --no-read-only --data --yes --force
tdsrv login       store tastytrade credentials (encrypted)   --secret-file --refresh-file --no-verify
tdsrv logout      delete every stored login, from the database file too (then delete the grant on my.tastytrade.com)
tdsrv start       run in the foreground                       --simulator --read-only --insecure
                  --allow-private-http --host --port
tdsrv service     install [--system --user-name U --dry-run] | uninstall | start | stop | restart | status | logs
tdsrv pair        one-time pairing code, QR and link           --permissions --ttl --name --url --json --no-qr
tdsrv devices     list [--json] | grant ID PERM… | deny ID PERM… | revoke ID [--regenerate-agent-token]
tdsrv status      what is running, where, with what           --json
tdsrv doctor      config, file modes, TLS, tastytrade reachability, clock skew, login   --offline
tdsrv update      install the newest release and restart the service   --check: only say whether there is one
tdsrv version     the version, and what the last update did
```

`pair`, `devices`, `status` and `doctor` act on the server in your config; with `--simulator`, on the simulator that `start --simulator` runs. A flag or word that a command doesn't take (`--readonly`, `read-only`) is refused before anything happens.

### Jobs

Heavy analysis runs on the server in worker threads and streams progress to the client that asked. `jobs.start {kind: "volatility", params: {symbol: "SPY", days: 365}}` returns 10/20/30/60-day historical volatility, the HV rank and percentile, and the IV rank when tastytrade's daily candles carry implied volatility. Daily candles are cached in SQLite. New kinds go in `apps/server/src/jobs/` (a `prepare` step for data, a pure compute function for the worker).

## Develop

Uses [pnpm](https://pnpm.io) (`corepack enable` picks the pinned version) and [Bun](https://bun.sh) for the server: the version in `.bun-version`, or newer. The server build refuses an older one.

```bash
pnpm install
pnpm typecheck
pnpm test
pnpm test:e2e
```

`pnpm typecheck` checks every package. `pnpm test` runs Vitest and the server’s Bun unit and integration tests. `pnpm test:e2e` builds the desktop app and drives it with Playwright against simulator servers.

- Run the server from source with `pnpm server start --simulator --config /tmp/tdsrv` after `pnpm server init --config /tmp/tdsrv`.
- Start the desktop with hot reload using `pnpm dev`. Set `TASTY_DESK_PAIR=<link>` to pair on start.
- Build the binaries in `apps/server/dist` with `pnpm server:build`.
- `pnpm bench` runs a load test on its own simulator. `pnpm startup` measures time to first content and live quotes at launch, and time to live quotes after waking.

### Testing against a real account (read-only)

Two opt-in suites. Put the client secret and refresh token in two separate files:

```bash
export TASTY_LIVE_SECRET_FILE=/path/to/secret TASTY_LIVE_REFRESH_FILE=/path/to/refresh
pnpm test:live
pnpm test:e2e:live
```

`pnpm test:live` tests GETs, streaming, symbols, chains and order dry-runs against the API. `pnpm test:e2e:live` logs in from those files and starts the server with `--read-only`. The app only clicks Review.

Neither can change your account. Both skip without the variables. Set `TASTY_LIVE_ENV=sandbox` for the sandbox.

## Benchmark

`pnpm bench -- --runs 3` starts a simulator server and opens a heavy two-window desk: a 150-symbol watchlist, two ±40-strike chains, two live charts, time & sales, positions, orders and the ticket. It prints CPU as **% of one core** per process, plus memory. Lower is better. Results go to `apps/desktop/bench-results/`. It works only in development builds, with a simulator, in a profile that has no saved pairing.

## Known limitations

- No Level 2 / market depth: tastytrade's API does not provide it.
- Before 9:30 ET, a stock's **Last** is the previous regular-session close. tastytrade's stream has no extended-hours trade event (`TradeETH`), but bid/ask and charts are live in extended hours.
- Futures-option P&L uses the multiplier tastytrade reports on the position. That path was not checked against a real futures-option position yet.
- The server's updates know no holidays: by themselves they install only at the weekend. A new version that starts well and only later turns out to be bad does not go back by itself.
- The fields tastytrade's replace (`PUT /accounts/{a}/orders/{id}`) accepts were taken from its documentation (order type, time in force, price, price effect, stop trigger, GTD date, external identifier) and are exercised only in the simulator so far; verify against sandbox before relying on order changes in production.
- Brackets are v1: single-leg opening entries only.

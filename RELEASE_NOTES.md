**Tasty Desk 0.2.5** adds four looks to the Mac app. Click **Look** in the status bar to try them. Every window changes at once, including charts and panels you’ve popped out. Your unfinished ticket stays open and the app remembers your choice when you quit.

- **Graphite** keeps the original dark desk and is still the default.
- **Workstation** fits more rows on screen with compact controls and clear borders.
- **Terminal** uses amber text on black.
- **Daylight** gives you a light desk and light charts.

## Update the apps

- **Mac** — Download the signed and notarized disk image for [Apple silicon](https://github.com/wynn-dev/tasty-desk/releases/download/v0.2.5/Tasty-Desk-0.2.5-arm64.dmg) or [Intel](https://github.com/wynn-dev/tasty-desk/releases/download/v0.2.5/Tasty-Desk-0.2.5-x64.dmg). Quit Tasty Desk, open the disk image and drag Tasty Desk into Applications. Choose **Replace**.
- **iPhone** — Open TestFlight and tap **Update** next to Tasty Desk. Keep the existing app installed. The reminder to check an unanswered order at tastytrade before dismissing it is now larger and easier to read.

**Sending live orders is not release-ready.** Keep the server read-only and devices at `read` + `preview`. Use tastytrade’s own app for real orders.

## What changed on the server

- **Account light.** If tastytrade reports an error after the account stream connects, the light no longer stays green. The server reconnects and refreshes the account before allowing orders or cancellations again.
- **Simulator.** It now confirms an account connection the same way tastytrade does, without repeating the account list.
- **Coming from 0.2.3?** You also get the [0.2.4 fixes](https://github.com/wynn-dev/tasty-desk/releases/tag/v0.2.4) for charts stuck on “Loading history…”, account connections and login errors.

## Upgrade the server from 0.2.4 or 0.2.3

You can update the apps or the server first. Your login, pairings, permissions and settings stay in place.

For a Linux x64 user service with `tdsrv` in `/usr/local/bin`, run this as the user who runs the service. Check `tdsrv status` first for the right data folder and `readOnly on`. Skip `init` and `login`.

```bash
(
  set -e
  cd "$(mktemp -d)"
  curl -fLO https://github.com/wynn-dev/tasty-desk/releases/download/v0.2.5/tdsrv-linux-x64
  curl -fLO https://github.com/wynn-dev/tasty-desk/releases/download/v0.2.5/SHA256SUMS
  sha256sum -c --ignore-missing SHA256SUMS
  sudo install -m 755 tdsrv-linux-x64 /usr/local/bin/tdsrv
  tdsrv service restart
  tdsrv version
  tdsrv status
)
```

Look for `tdsrv-linux-x64: OK`, version `0.2.5`, `server running`, the same device count and `readOnly on`. Use `tdsrv service logs` to follow the account connection.

For Linux arm64, substitute `tdsrv-linux-arm64`. On Apple silicon, use `tdsrv-darwin-arm64` and `shasum -a 256 -c --ignore-missing SHA256SUMS`. For a new server, a foreground process or a system-wide service, see the [setup and restart instructions](https://github.com/wynn-dev/tasty-desk/blob/v0.2.5/README.md#install-the-server). From 0.2.2 or earlier, read the [0.2.3 upgrade notes](https://github.com/wynn-dev/tasty-desk/releases/tag/v0.2.3) first.

Not affiliated with tastytrade, Inc. Trading involves risk.

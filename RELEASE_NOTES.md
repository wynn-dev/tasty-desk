**Server update only.** Update `tdsrv` to 0.2.4 and keep using the 0.2.3 apps. You can keep your login, pairings, permissions and settings.

- **Mac 0.2.3** · [Apple silicon](https://github.com/wynn-dev/tasty-desk/releases/download/v0.2.3/Tasty-Desk-0.2.3-arm64.dmg) · [Intel](https://github.com/wynn-dev/tasty-desk/releases/download/v0.2.3/Tasty-Desk-0.2.3-x64.dmg) · [Checksums](https://github.com/wynn-dev/tasty-desk/releases/download/v0.2.3/SHA256SUMS)
- **[iPhone 0.2.3](https://github.com/wynn-dev/tasty-desk/tree/v0.2.3/apps/mobile#release-testflight)** · Keep your existing TestFlight build.

**Sending live orders is still not recommended.** Keep the server read-only and devices at `read` + `preview`. Use tastytrade’s own app for real orders.

## What changed

- **Charts stuck on “Loading history…”** The server now recognizes the short names dxFeed returns for 1-minute, hourly, daily and weekly bars. This also fixes missing bars in volatility calculations and the daily cache.
- **Orange Account light.** The server now accepts a confirmation that matches the request but omits the account list. This matches a captured tastytrade message. We haven’t confirmed on a live account that it caused the orange light. Look for `Account stream: connected.` in the server log. If it stays orange, look for `Account stream:` followed by the reason and `Trying again.`
- **Login refused.** When tastytrade gives a reason, `tdsrv login` shows it and explains when to recopy the refresh token.

## Upgrade from 0.2.3

For a Linux x64 user service with `tdsrv` in `/usr/local/bin`, run this as the user who runs the service. Check `tdsrv status` first for the right data folder and `readOnly on`. Skip `init` and `login`.

```bash
(
  set -e
  cd "$(mktemp -d)"
  curl -fLO https://github.com/wynn-dev/tasty-desk/releases/download/v0.2.4/tdsrv-linux-x64
  curl -fLO https://github.com/wynn-dev/tasty-desk/releases/download/v0.2.4/SHA256SUMS
  sha256sum -c --ignore-missing SHA256SUMS
  sudo install -m 755 tdsrv-linux-x64 /usr/local/bin/tdsrv
  tdsrv service restart
  tdsrv version
  tdsrv status
)
```

Look for `tdsrv-linux-x64: OK`, version `0.2.4`, `server running`, the same device count and `readOnly on`. Use `tdsrv service logs` to follow the account connection.

For Linux arm64, substitute `tdsrv-linux-arm64`. On Apple silicon, use `tdsrv-darwin-arm64` and `shasum -a 256 -c --ignore-missing SHA256SUMS`. For a new server, a foreground process or a system-wide service, see the [setup and restart instructions](https://github.com/wynn-dev/tasty-desk/blob/v0.2.4/README.md#install-the-server). From 0.2.2 or earlier, read the [0.2.3 upgrade notes](https://github.com/wynn-dev/tasty-desk/releases/tag/v0.2.3) first.

Not affiliated with tastytrade, Inc. Trading involves risk.

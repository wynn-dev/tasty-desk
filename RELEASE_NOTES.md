**Install Tasty Desk 0.2.7 by hand on your Mac and server.** Starting with the next release, they can update themselves or you can choose **Update both**.

**Sending live orders is not release-ready.** Keep the server read-only and devices at `read` + `preview`. Use tastytrade’s own app for real orders.

Before sending again, check fills and final order status in tastytrade's app.

## Install 0.2.7

**Mac** — Download for [Apple silicon](https://github.com/wynn-dev/tasty-desk/releases/download/v0.2.7/Tasty-Desk-0.2.7-arm64.dmg) or [Intel](https://github.com/wynn-dev/tasty-desk/releases/download/v0.2.7/Tasty-Desk-0.2.7-x64.dmg). Quit Tasty Desk, open the disk image, drag Tasty Desk into Applications and choose **Replace**.

**iPhone** — Update to build 9 in TestFlight.

**Server (user service)** — Run the [one-time commands](https://github.com/wynn-dev/tasty-desk/blob/v0.2.7/README.md#one-time-upgrade-for-a-user-service) as the service owner while no order, change or cancel is being sent. You need Linux (x64 or arm64) or an Apple silicon Mac, `tdsrv` on your `PATH`, `curl`, GitHub access and `sudo`. Check the note below the commands for custom folders.

Your installed `tdsrv` checks the signature, version and checksum. The commands install the new server in your data folder and restart it. The last step uses `sudo` to replace `/usr/local/bin/tdsrv` with a link to that copy. Login, pairings, permissions, settings and start options stay intact.

**Other servers** need [manual updates](https://github.com/wynn-dev/tasty-desk/blob/v0.2.7/README.md#3-run-it) every time. Before stopping or restarting the server, wait for the server to receive a response to every order, change and cancel it has sent. After 0.2.7, use `sudo tdsrv update && sudo tdsrv service restart` for system-wide services. If you start the server by hand, stop it, run `tdsrv update` and start it again.

## Future updates

- **Mac** — Updates download in the background and install when you quit. To restart sooner, open **Update** in the status bar. The app never restarts itself.
- **Server** — Only user services update themselves, and only on weekends (Friday 8:05 PM to Sunday 5:45 PM New York time), after order reviews finish.
- **Update → Update both** works anytime, even during market hours, on a Mac with trade permission. You’ll see progress for each. The app restarts only after the updated server is back. With read-only permissions, use `tdsrv update` on the server to skip the weekend wait.

Only the user service’s updater waits for orders, changes and cancels in progress. A missing order confirmation can also delay these updates. Review unsent orders again after a restart.

In tests with 1 GB of data, successful updates took the server **offline for 3–9 seconds**. If startup fails or takes over 90 seconds, the previous server and database return automatically. Recovery took about 6 seconds after a crash and 96 seconds when startup stalled.

**To turn off automatic updates**, uncheck **Update automatically** in **Tasty Desk → Check for Updates…**. On the server, set `"autoUpdate": false` in `config.json` and restart.

Not affiliated with tastytrade, Inc. Trading involves risk.

# Tasty Desk wire protocol (v2)

**v2 (order safety).** Every order action names its account; orders are previewed into server-stored *intents* and submitted by intent id; one `account` event per account; new `intent` and `alarm` events. The server's minimum is v2: v1 clients are refused at the handshake (4400), and the v1 order methods answer `bad_request` with a pointer here.

**v2.1 (options analytics, additive).** Same protocol number: `ready.features` lists `chain.enriched`, `market.metrics` and `analytics.surface`; new methods, two new events (`metrics`, `surface`) and new optional fields on `chain.get`. Older clients ignore all of it; newer clients check `ready.features` before calling the new methods (an older server answers `unknown_method`). See [Options analytics](#options-analytics).

Clients (the desktop app, later iOS) talk to a Tasty Desk server over **one WebSocket**. JSON text frames carry the handshake, RPC and events; binary frames carry quote batches. The reference implementation is `packages/protocol` (`TastyDeskClient`, codecs, types). This document is what another client needs to interoperate.

- Endpoint: `wss://<host>[:port]/v1/ws` (or `ws://` where the server allows plain HTTP; see the README's security model).
- Max frame: 1 MiB either way. The server closes bigger frames.
- Clients send **text frames only**.
- A browser `Origin` header must match the server's public URL; native clients send none.

## 1. Handshake

```
server → {"t":"hello","protocol":2,"minProtocol":2,"server":{"id":"<serverId>","name":"…","version":"0.2.0"},"nonce":"<32 random bytes, base64url>"}
client → {"t":"auth", …}   or   {"t":"pair", …}
server → {"t":"ready", …}  or   {"t":"error","code":"4401","message":"…"} and close
```

The simulator and the live server of one installation are two servers: each has its own `server.id`, devices, settings and orders, and a device paired with one is unknown to the other (4401). Clients keep what they store per `server.id`. One server runs per data folder. Earlier versions kept both in one folder: the first time such a folder is used for live, its pairings are removed, and those devices are refused with 4401 and a message that says why.

A machine-readable example of every handshake message, built from the current types, is in `packages/protocol/tests/fixtures/interop-v2.json` (a test keeps it, and the examples here, in step with `PROTOCOL_VERSION`).

The client must answer within 15 s. `protocol` in the client's message must be within `[minProtocol, protocol]` of the hello, else the server closes with 4400.

### Device keys and the signed challenge

Every device holds an **ECDSA P-256** key pair. The server stores only the public key (SubjectPublicKeyInfo DER, base64url). A signature is ECDSA with SHA-256 over these UTF-8 bytes, lines joined with `\n`:

```
tasty-desk/1
<purpose>            auth | pair
<serverId>           from hello.server.id
<nonce>              from hello.nonce (single use: only valid on this connection)
<subject>            auth: the device id; pair: the device public key (base64url SPKI)
<tlsFingerprint>     lowercase hex SHA-256 of the server certificate the client saw, or empty
```

Signatures may be raw `r||s` (64 bytes, what WebCrypto produces) or DER (what the iOS Secure Enclave produces), base64url-encoded.

**Channel binding.** When the client can see the server certificate (it always can when it pinned a self-signed one), it puts the fingerprint in both the signed payload and the message (`tlsFingerprint`). A server that terminates TLS itself compares it with its own certificate and refuses a mismatch, so a signature relayed through someone else's TLS endpoint is useless. Behind a reverse proxy the server cannot check this; there, normal CA validation protects the link.

### Pair (first connection)

```json
{"t":"pair","protocol":2,"code":"7KQ2M-9XD4P","publicKey":"<b64url SPKI>","name":"Ada's MacBook",
 "signature":"<b64url>","tlsFingerprint":"<hex, optional>","client":{"name":"Tasty Desk","version":"0.2.0","platform":"darwin"}}
```

The code comes from `tdsrv pair` (Crockford base32, 10 characters, single use, 10 minutes by default; the server stores only its SHA-256). The server checks the signature **before** spending the code, then registers the device with the permissions the code carries (default `read`, `preview`). After 20 wrong codes, pairing is locked until the owner runs `tdsrv pair` again. Auth and pairing attempts are rate limited per client IP.

A pairing link bundles everything: `tastydesk://pair?url=<server url>&code=<code>&fp=<cert sha256 hex>&name=<server name>`. `fp` is present for self-signed certificates; the client must then pin it.

### Auth (every later connection)

```json
{"t":"auth","protocol":2,"deviceId":"dev_…","signature":"<b64url>","tlsFingerprint":"<hex, optional>","client":{…}}
```

### Ready

```json
{"t":"ready","protocol":2,"paired":false,"heartbeatMs":15000,
 "device":{"id":"dev_…","name":"…","permissions":["read","preview"],"createdAt":"…","connected":true},
 "status":{ConnectionStatus},
 "features":["tradeConfirm","watchlists","chain.enriched","market.metrics","analytics.surface"]}
```

`features` (v2.1) lists additive capabilities. Older servers omit it; clients must not call a feature's methods when it is missing.

## 2. RPC

```
client → {"t":"req","id":7,"method":"symbols.resolve","params":{"input":"AAPL"}}
server → {"t":"res","id":7,"ok":true,"result":{…}}
server → {"t":"res","id":7,"ok":false,"error":{"code":"forbidden","message":"…"}}
```

Omit `id` for fire-and-forget calls; the server then sends no response. Clients do not retry calls in general. `orders.submit` is the exception, because it is idempotent on the server (keyed by `intentId`). If the connection drops before the answer, the reference client reconnects and sends the **same** call again; the server answers with the stored outcome and never dispatches twice. The phone app (§2a) sends `orders.submit` once: its signature is only valid on the connection it was made for. After a lost answer it asks `intents.get` until the server says what happened. It saves the intent's id before it sends, so it asks this also after it was closed, paired again (as another device: `intents.get` answers any device that may read) or connected to another server in between.

Quote subscriptions carry at most `MAX_SUBSCRIPTION_BATCH` (1,000) symbols per request; larger sets (including the replay after a reconnect) go out as several acknowledged requests. Each connection's quote interest is a set: re-sending a symbol does not count twice.

Error codes: `forbidden`, `bad_request`, `unknown_method`, `rate_limited`, `read_only`, `not_connected` (server has no tastytrade session), `not_found`, `confirm_required` (a trade-key signature is missing or invalid, or the phone has no trade key yet; nothing was sent or changed), `conflict` (a synced write was based on an old revision), `internal`. Client-side only: `connection_lost`, `timeout`.

### Methods and permissions

Each device has a subset of `read`, `preview`, `trade`, `modify`, `admin` (orthogonal: `admin` does not imply `trade`).

| Method | Params | Permission |
| --- | --- | --- |
| `status` | – | read |
| `device.me` | – | read |
| `symbols.resolve` | `{input}` | read |
| `symbols.search` | `{query}` | read |
| `chain.get` | `{underlying: Instrument}` | read |
| `account.snapshot` | `{accountNumber?}` (default: this device's chosen account, else the first) | read |
| `account.snapshots` | – (every account) | read |
| `account.todayOrders` | `{accountNumber}` (all pages) | read |
| `account.select` | `{accountNumber}`: this device's default account. **View state only**: no order ever uses it | read |
| `watchlists.remote` | – | read |
| `quotes.sub` / `quotes.unsub` | `{symbols: string[]}` (streamer symbols) | read |
| `candles.sub` | `{symbol, period, fromTime, rth, extend?}` (period: `30s`, `5m`, `1h`, `1d`, `1w`, `1mo`, …); `extend: true` = an existing subscription now needs history from an earlier `fromTime` (the server backfills and sends a new snapshot; the subscription count does not change) | read |
| `candles.unsub` | `{symbol, period, rth}` | read |
| `ts.sub` / `ts.unsub` | `{symbol}` | read |
| `orders.preview` | `{accountNumber, operation?: place\|bracket\|replace, (order, closes?)? \| bracket? \| (orderId, changes)?, clientRequestId?, submit?}` → `OrderIntent` | preview |
| `orders.submit` | `{intentId, accountNumber, request?}` → `OrderIntent` | preview + trade (place, bracket) / preview + modify (replace) / modify (cancel), checked per intent |
| `orders.prepareCancel` | `{accountNumber, orderId? \| complexOrderId?, clientRequestId}` → `OrderIntent` (`reviewed`; sent by `orders.submit`): its `summary` lists every open order it ends, and it is sent only while they are as listed, or less of it | modify |
| `orders.cancelAgain` | `{accountNumber, intentId, orderId?, clientRequestId}` → `OrderIntent` (`reviewed`; sent by `orders.submit`): another cancel after the one `intentId` names, whose outcome is unknown; `orderId`: only that order of its group. It must be one of the choices in the first one's `cancelAgain` | modify |
| `intents.get` | `{intentId}`, or `{accountNumber, clientRequestId}` for the calling device's own intent sent with that request id, in whichever environment: the way to find what became of a request whose answer was lost (`not_found` = the server has no record of it). Both ways answer alike: an unsent intent past its TTL is `expired`, an unknown cancel has its `cancelAgain` (only in the server's own environment) | read |
| `intents.list` | `{accountNumber?, limit?, since?, unresolved?}`; `unresolved: true` lists **every** unknown or in-flight intent, and the calling device's own cancels that were rejected or whose orders filled, partly filled or ended some other way and which it has not acknowledged in that version and with that outcome, regardless of age or how many newer ones exist (clients load it separately at startup) | read |
| `intents.recheck` | `{intentId}`: look for evidence of an unknown outcome now | read |
| `intents.acknowledge` | `{intentId, seen?, outcome?}`: this device saw the unknown-outcome warning, or the result of its cancel. `seen` is the `broker.updatedAt` it was shown (0 if there was none) and `outcome` the outcome; anything newer, and any other outcome, is unseen again: hiding "unknown" does not hide that it then expired unsent. Without `outcome` (older clients) only the version counts. Without `seen` it covers what the server knows at that moment, but never a cancel's result (a fill, a partial fill or another end). Recorded **per device** in `acknowledgements`; it never hides the warning for anyone else and never changes the outcome | read |
| `server.setReadOnly` | `{readOnly}` | read to turn on; admin to turn off; never when locked |
| `devices.list` / `devices.grant` / `devices.revoke` | `{deviceId, permissions?}` (`grant` sets the exact list) | admin |
| `agent.status` | – | read |
| `agent.update` | `{patch: Partial<AgentSettings>, settingsVersion?}`: with the `settingsVersion` of the `AgentStatus` the change was decided on, a change that would let agents do more without approval is refused (`bad_request`) if the settings are no longer that version; reductions always apply | admin |
| `agent.regenerateToken` | – | admin |
| `agent.token` | – (reveals the MCP bearer token; audited) | admin |
| `approvals.respond` | `{id, approved}` | the approval's permission (trade or modify) |
| `jobs.kinds` | – | read |
| `jobs.start` | `{kind, params}` → `{jobId}` | read |
| `jobs.cancel` | `{jobId}` | read |
| `state.get` | `{prefix?}` or `{keys?}` → `{entries: UserStateEntry[], rev}` (all entries when both are omitted) | read |
| `state.set` | `{key, value, baseRev?}` → `UserStateEntry` | read |
| `state.delete` | `{key}` → `UserStateEntry` (`deleted: true`) | read |
| `device.setTradeKey` | `{publicKey, proof, previous?}` (see §2a) | read |
| `devices.clearTradeKey` | `{deviceId}`; a device cannot clear its own | admin |
| `watchlists.get` | – → `{lists, rev}` | read |
| `watchlists.set` | `{lists, baseRev}` → `{lists, rev}`; `conflict` unless `baseRev` is current | read |
| `market.metrics` | `{symbols: string[]}` (≤ 100) → `MarketMetrics[]` (v2.1) | read |
| `market.metrics.sub` / `.unsub` | `{symbols}` → current `MarketMetrics[]`; then `metrics` events (v2.1) | read |
| `analytics.surface.subscribe` | `{symbol}` → current `VolSurface`; then `surface` events (v2.1) | read |
| `analytics.surface.unsubscribe` | `{symbol}` (v2.1) | read |

Types (`OrderRequest`, `OrderIntent`, `Instrument`, `ConnectionStatus`, …) are in `packages/core/src/types.ts`; params in `packages/protocol/src/wire.ts`. Placements and changes are rate limited per device; cancels have their own, larger budget so getting out is never starved. Every dispatch is audited with the device id.

### User state

`state.*` stores small JSON documents that the owner's apps share: chart drawings, indicators and series type per symbol (`chart/<symbol>`), and later preferences. It is **per server**, not per device, so every paired device reads and writes the same values (any device with `read` may, since it is the owner's own UI state, not brokerage data). Without `baseRev`, the last write wins. Watchlists have methods of their own (`watchlists.*`), with a revision.

```ts
interface UserStateEntry { key: string; value: unknown; rev: number; updatedAt: string; deviceId?: string; deleted?: boolean }
```

- Keys: 1–128 characters of `A–Z a–z 0–9 . _ : / -`. Values: any JSON up to 256 KiB serialized. At most 5,000 keys.
- `rev` is server-wide and increases with every write, so a client can drop an event older than what it already has.
- For `state.set`, pass the entry's `rev` as `baseRev` (0 for a missing key). A mismatch returns `conflict` without writing. Read the key again, merge and retry.
- Both apps use this check for `chart/<symbol>` and merge drawings by ID. The phone changes only `drawings` and keeps its chart settings local.
- Every write is pushed as a `userState` event to **every other** connection (other devices and the writer's other connections), not back to the connection that wrote it.
- Clients that were offline call `state.get` again after reconnecting.

### Options analytics

Added in v2.1, all read-only and client-agnostic (the iOS app uses the same calls). Types are in `packages/core/src/types.ts`; the math is in `packages/core/src/options/` so every client computes the same numbers.

**Market metrics** (`market.metrics`). tastytrade's `/market-metrics`, normalized: every volatility is a decimal (0.18 = 18%), including the 30-day IV and HV fields tastytrade sends in percent; ranks and percentiles are 0..1.

```ts
interface MarketMetrics {
  symbol: string
  ivIndex?, ivIndex15d?, ivIndex5dChange?, ivRank?, ivRankTos?, ivRankSource?, ivPercentile?
  iv30?, hv30?, hv60?, hv90?, ivHv30Diff?
  liquidityRating?, liquidityRank?, beta?, corrSpy3m?
  dividendYield?, dividendExDate?, dividendPayDate?
  earnings?: { date?, estimated?, timeOfDay?, lateFlag?, visible? }
  borrowRate?, lendability?
  expirationIvs: { date, chainType?, settlement?, iv }[]
  fetchedAt: number            // ms epoch the server fetched it
}
```

The server caches metrics for 60 s and coalesces concurrent requests into one REST call (≤ 100 symbols), so clients may ask freely. `market.metrics.sub` adds the symbols to this connection's set (≤ 500) and returns the current values; a `metrics` event (one symbol each) follows whenever a refresh (about every minute) changes the numbers. A failed refresh answers with the last values.

**Enriched chains** (`chain.get`, feature `chain.enriched`). Every expiration gains optional fields, and the chain gains `roots` and `metrics`:

| Field | Meaning |
| --- | --- |
| `kind` | `W` weekly (including dailies), `M` standard monthly (tastytrade "Regular"), `Q` quarterly, `EOM` end of month, `?` other |
| `chainType` | tastytrade `option-chain-type` (`Standard`, …) |
| `t` | years to settlement. **Day count: calendar time / 365**, to 09:30 ET on the date for AM-settled options and 16:00 ET for PM-settled ones (at least 15 minutes) |
| `iv` | tastytrade's implied volatility for this expiration (`option-expiration-implied-volatilities`, matched by date and settlement) |
| `spot`, `expectedMove` | the underlying price the server saw and the 1σ move `spot · iv · √t` in points |
| `straddleMove` | 0.85 × the ATM straddle mid, when the server had live quotes for it |
| `earnings`, `exDividend` | the next earnings / ex-dividend date is today or later and on or before this expiration |

Clients should recompute the expected move with their live spot (`expectedMove(spot, iv, t)` in core). Index chains list each root's expirations separately (SPX: `SPXW` PM dailies, weeklies, quarterlies and end-of-month; `SPX` AM monthlies; `SPXO` AM weeklies), each with its own `root` and `settlement`.

**Volatility surfaces** (`analytics.surface.subscribe {symbol}`, feature `analytics.surface`). The server samples DXLink Greeks for up to 12 expirations (log-spaced in time, one root per date) and, per expiration, the strikes within about ±2.2σ√t of the spot (≈ 1Δ–99Δ): out-of-the-money puts below the spot, calls above, both sides at and next to the money. The options are subscribed through the shared hub (reference-counted with every client's quote subscriptions), at most **1,500 options per surface** and never past the server's DXLink budget (24,000 of tastytrade's 25,000), at most 4 surfaces at once (`rate_limited` beyond). Subscriptions are released 10 s after the last subscriber leaves; the strike plan is refreshed every 5 minutes as the spot moves. The surface is rebuilt every 3 s and a `surface` event goes to subscribers only when it changed.

```ts
interface VolSurface {
  symbol: string
  state: 'loading' | 'live' | 'stale' | 'error'   // stale: DXLink down or no IV newer than 2 min
  error?: string
  seq: number                  // increases with every published update
  asOf: number                 // ms epoch computed
  dataAt?: number              // newest Greeks that went into it
  spot?: number
  subscribed: number           // options this surface holds
  gridDeltas: number[]         // grid columns: call-equivalent delta 0.95 (5Δ put) … 0.05 (5Δ call)
  grid: (number | null)[][]    // IV per [expiry][delta]; null where nothing is known
  gridFlags: number[][]        // quality per cell (below)
  expiries: SurfaceExpiry[]    // ascending time
  metrics?: { ivIndex?, ivRank?, ivPercentile?, hv30? }
}
interface SurfaceExpiry {
  date, dte, t, kind, settlement?, root?, spot?
  strikes: number[]            // smile, ascending
  ivs: (number | null)[]       // OTM side; the two sides are averaged at the ATM strike
  deltas: (number | null)[]    // call-equivalent (put delta + 1)
  flags: number[]              // quality per strike
  bidIvs?, askIvs?             // (number | null)[]: the quote's bid and ask in volatility, around `ivs`; null when not quoted or not live
  atmIv?, metricsIv?           // ATM IV at the spot; tastytrade's IV for the expiration (cross-check)
  straddle?, expectedMove?     // ATM call + put mid; spot · atmIv · √t
  rr25?, bf25?, rr10?, bf10?   // risk reversal IV(c) − IV(p); butterfly (IV(c) + IV(p)) / 2 − ATM
  pcSkew?                      // (IV(25Δ put) − IV(25Δ call)) / ATM IV
  quality: { points, live, stale, missing }
}
```

Quality flags: `0` live, `1` interpolated between live points (a missing strike), `2` extrapolated flat beyond the sampled range, `3` stale (IV older than 2 minutes), `4` missing (no data for the whole expiration: its grid row is interpolated in total variance σ²t between its neighbours). Skew metrics are only given when the 25Δ / 10Δ points are inside the sampled range, never extrapolated. Under backpressure `surface` and `metrics` events coalesce per symbol (latest wins).

### Order intents

Order safety is the server's job. The flow, for devices and agents alike (`apps/server/src/orders/`):

Four rules hold for every send, whichever action it is and whoever asks:

- **It counts everything received by then.** Each order in any answer (one order, a group, any page of any list) and in any stream message is part of the account's state the moment it arrives, also while a longer read it came in goes on, and also when somebody else asked for it. The same holds for the positions. An answer keeps the moment it was asked for, so an older one never undoes a newer one. Only a completed read can show that something is *not* there, settle a conflict, or allow another cancel.
- **A position is current only once it has every known fill.** When any report (stream, list, the answer to our own request) shows more of an order executed than was known, each position it is in has `stale: true` in the snapshot until a report of the position newer than the fill, or a read of the positions asked for after it was heard, says what it is (only a read, when another fill in it was within a second of that one: a report dated after both may have only the first); so has one whose last report can't be read. A second later the server reads the account's positions, once for all of them, and again ever more slowly (2 s to 1 min) while a read fails, dates the position before the fill or contradicts its last report. A read can be behind the stream. One that contradicts the last report that could be read (another quantity, or it leaves out a position the report has while no fill later than the report is known) and isn't dated later is never believed on its first answer: what was reported stays, `stale`, and is read again. What the reads still say a minute after the first that did is so, except that one dated before a position that is held never replaces it: only the mark goes. A read asked for before a report came says nothing about that position. A report that can't be read is never compared with: the first read that isn't dated before it settles it (one that is could let a send through on an older position). A position is never worked out from an order, and a failed read changes none. The apps show a stale position and every total it is in as not current. It is for display: what is checked before a send does not depend on it.
- **It ends with the answer to its own request**, or with a restart of the server, which makes it `unknown`. Statuses and fills that arrive before are recorded and shown (`broker`), but the outcome stays `pending`: they do not settle it, let another send go first or offer another cancel. They count as soon as the request has ended.
- **There is one record of an order, and every decision reads that**, never a single answer or message: a read of one order or of a complex order goes into the record first, and gives the record. So an answer that leaves out what tastytrade said before hides nothing, and lets nothing go out that the full answer would have refused. It is always one of tastytrade's own reports: the latest one, and of two with the same status the one that names every leg the order is known to have. No quantity, price or status in it is worked out here. Known are the legs of every report so far, each for the most it was for (saved like the fills, in the table `order_legs`), and the legs the server placed the order with, each for as many as it sent (found by its `external-identifier`). A replacement is known only from tastytrade: it is for what was left of the original by then. Three things are taken over from an earlier report when a later one leaves them out: the complex order it belongs to with its tag, the order it replaces, and its identifier and GTC date. The account's state is the only record; what is saved (`order_records`) is its copy, written whenever a report changes it. An order that isn't in memory is read back from there before any report goes into it or anything is decided by it, so **a restart or a new login changes nothing**, neither what is known of an order nor what is in doubt about it, also if tastytrade never names it again. The first list after it is then judged like any other (an order missing from it is asked for, see Reconciliation). A database from before that table gets it once, at the first start (`IntentStore.fillRecords`). That server kept what it had worked out itself beside what tastytrade reported, so little of it counts: an order ended only if a saved report of tastytrade says so, and it stays ended. Every other order that a request there names, reviewed or sent, is uncertain (below) until tastytrade gives a complete answer about it, and the server asks for each. The complex orders, the order each took the place of, what the server sent, and the legs and quantities it knew are kept, and only added to. An answer that an earlier login asked for and that arrives after it ended goes into the same record, as one asked for before everything there: the legs, complex order, fills or end it tells of count, and it settles nothing. The server goes on asking for one that is in doubt. Only that two versions are a conflict (see Reconciliation) is not saved: a restart reads the whole account anew, and what filled counts from both. For an order that replaces one of a complex order, and names none itself, that one's is read and checked as its own, and it has that one's part in it; but a cancel of that complex order does not count as one that reaches it.
  - **An order that ended has ended.** Once any report shows it, no other makes the order work again, and nothing is sent for it any more.
  - **What a read proves depends on when it was asked for.** One asked for after everything else heard of the order settles what is open about it. Heard is every report that says something new or gives a new reason for doubt, whoever brought it and whether or not it became the record. If it has the status go back (`Live` after `Cancel Requested`), that is a conflict and takes two more that agree. One asked for earlier settles nothing: its fills count, and the rest only if it has a later `updated-at` or a status further along. With the same version as in a read asked for since, it does not replace that one, also when a scan merges it again later. Stream messages and the answers to requests that change something are no reads: they are news, and settle nothing. A list of the whole account shows that an order is gone only if it was asked for after that order was first heard of.
  - **Where the reports disagree the order is uncertain**: one, of whatever date, leaves out a known leg, has less of it or gives it another instrument type (those never change with time), or two with the same `updated-at`, status and fills differ in price, type, time in force, `cancellable`, `editable` or complex order. So is a working order of which an answer dated before the record (`updated-at`) says something the order can't have got here from by working on: it can't be read, it has a status as far along or further, or the same status with another price or the like. (One with an earlier status is only from before, and changes nothing.) So is an order that shows nothing left to fill while its status is not `Filled`, until its size is confirmed: by the request the server placed it with, or by a read asked for after that report (a report may list just what filled). So is a working order that a complete list of the live orders leaves out (see Reconciliation). An uncertain order never counts as filled. It holds back a change and another cancel of it, and every order, bracket and change in a symbol it has or should have a leg in, also when it ended; the `error` names the order and what its reports disagree in, a review of an order warns of it (`uncertain_order`). A first cancel of it still goes out, unless it ended or that doubt came, changed or went since the review. The server asks for the order again until a complete answer settles it.
  - An intent has no version of its own: `broker.orders[]` follows the account's record, also when that goes back. A cancel whose order is `Live` again, as settled above, is `unknown` again, and what allows another cancel stays the same: a complete recheck asked for after that, and a device. A restart of the server or a new login changes nothing: what is saved of an order stays the record until a report replaces it, by the same policy (see Reconciliation) as within a session. So an order saved as ended stays ended. One saved as working keeps its saved status while tastytrade shows only older reports of it, and is uncertain until it says something as recent, as its price and the like are only known from those.
  - Clients get this with the order: `uncertain` says what the reports disagree in, with each term that a later report without all legs has otherwise and what that is there (a reviewed cancel compares this text), and `missingLegs` lists the known legs that the report shown leaves out (`quantity` 0: never read; `filled`: what of it is known to have filled) or has with another instrument type. What an order is and does is told by both together (`wholeOrder` in `packages/core`). A leg that a report leaves without its action, symbol or instrument type gets what is missing from the one known leg it can be, before anything is recorded or shown, and the order stays uncertain. A leg without its action or symbol for which several fit, or none is known, stays unnamed: nothing it says executed is recorded, counted or shown. One with its action and symbol is identified, also in a first report without its type: what it says executed is recorded, counted and shown. A known leg that the report leaves out has only the fills on record, also when the report says that the order filled. When such a report puts the leg's fill on record is said at the end of this list. Both are absent otherwise. `broker.orders[]` of an intent has `uncertain` too. Every status text then ends in ", unconfirmed" (`orderStatusText` in `packages/core`), and a cancel's `summary` names the missing legs. Only an order that is neither `uncertain` nor `notFound` proves that another order ended or that a cancel worked, or makes a result a success (`isUnconfirmed`). One exception: a change's new order that filled in part was taken on, so it stands for the original also while `uncertain`. Never while `notFound`: then the original is listed as tastytrade lists it.
  - What an agent may do with an order goes by all legs it is known to have, listed or missing. So it does by those of every order in the same complex order, which is read for the agent's review; if it can't be, the agent is refused. If there may be a leg nobody named, its type is unknown and the agent is refused. An order that was already in such an older database, by name or with a fill, no agent may change or cancel, whatever its legs: nor one in the same complex order, or one that took its place. It is refused at the review and again at the send, for as long as those orders are there. A device isn't limited by this.
  - **Who belongs to a complex order is never taken from a list of open orders.** It is every order that any report or answer so far, or what is saved of them, named in it, and every order that took the place of one of these, or whose place one of these took. What became of each says its record. The reviews of cancels and changes and what a bracket's exits will close all start from there. One that the complex order's answer leaves out is read by itself if it may still work or is an entry. That tastytrade does not have it (404) is a report like any other: it takes no order out of its group and lowers nothing that is known. If the record says how the order ended, that stands, with its fills. If not, the order may still work, unless another took its place (one that was rejected did not), and what it filled is the least it filled: its bracket's exits may close more than that, so a close is refused, and a cancel's review says so: the order's line ends in "as last seen; tastytrade doesn't show it now", or, if nothing ever told what the order is, says that this couldn't be read and that it may still work.
  - An order reported `Filled` filled each leg that this report names, for the quantity it gives. That a known leg it leaves out filled too is only implied: it goes on record only from a report of which every field could be read and whose own legs are for all that is known of them. Any other leaves that leg at the fills on record until a full answer.
- **A value that can't be read is not a value.** A quantity, direction, remaining quantity, fill, status, price, `cancellable` or the like that is missing where tastytrade always sends it, or that is no number, word or flag it can be, is never taken for zero, flat, done or no. What needs that value is refused with a reason that names it: the review of an order needs the position in each of its symbols, a bracket, an order that takes from a position and a single future's plain `Buy`/`Sell` need it again at the send, with the progress of the orders in the symbol, a change needs every field of its order, another cancel after an unknown one needs the order's progress and `cancellable`, a first cancel only its status. Numbers in digits, an explicit 0 and an empty list are values. A flag that is left out means no, and a remaining quantity or fills left out are only not known. `null` is the same as left out.

**Idempotency keys are bound to one request.** A `clientRequestId` (preview, any cancel) is bound to a canonical fingerprint of environment, account, operation, target and payload. The same request again returns the same intent; reusing the key for anything else is refused with `bad_request` before any network call. Two cancels of one order send one DELETE: the first to be claimed for sending wins, and any other (whoever asks, with a key of its own) becomes an intent with outcome `refused` whose `error` says whether the first is being sent, has an unknown outcome or was accepted. Two cancels are for the same orders when the broker orders behind them overlap: a complex order and one of its orders count as the same, whichever was asked for first. A cancel that is in flight or unknown holds back others until it is resolved, however long that takes; one that is only prepared, or waiting for an approval, holds back nobody. An accepted one holds back others for the review time and for as long as the order is reported `Cancel Requested`.

**What an order does to a position.** The review of every order (place, bracket, change; from a device or an agent) states what each leg does to the position it was compared with, and the order goes out only while that is still true. The intent shows it in `effects`, per leg: `symbol`, `action`, `quantity`, the signed `position` at review and `effect`: `opens`, `adds`, `reduces`, `closes` or `reverses` (through zero to the other side). The `summary` says it too ("Closes 1 of long 2 /ESH7", "Closes long 1 /ESH7 and opens short 1"), except for a `… to Open` leg that just opens. So a single future's plain `Sell` against a long is known to reduce it, whoever sends it and also as the exit of a bracket, without anyone saying so. The server compares with positions it reads from tastytrade for the review. For a leg that takes from its position, or must only close, and for a bracket's entry, that answer must agree with the server's own account, and no fill in the symbol may be heard of while it is read; otherwise the review is refused, to be asked for again.

At the final dispatch boundary the server reads the positions again. Every leg that reduces, closes or reverses (and a bracket's entry) needs exactly the position of its review, in that answer from tastytrade, in tastytrade's latest answer to anybody **and** in the server's own account, and nothing more executed in the symbol than the server knew of at review. Any difference, a larger position included, refuses the review for good and `error` says what changed: "You now hold 0 /ESH7, so this would open a short". So does a position that cannot be read. A single future's plain `Buy`/`Sell` that opened or added at review must still take nothing from the position in either of the two, and the position must show every fill the server heard of since; more of the same side is no reason to refuse. (A `… to Open` leg says to tastytrade itself that it opens, and is sent.) While the account is not synchronized only an order that takes nothing from a position can be reviewed.

`closes: true` with `order` says that the order must only close: the desktop's Close, the iPhone's order for a single future that only brings its position down, an agent's `preview_order`. A `… to Close` leg says it by itself. The review of such an order is refused at once if the position is not there, is on the other side, or is smaller than the leg plus what other orders already close of it: working orders on the same side that are not `… to Open` (orders of one group, or an order and its replacement, count once, with the largest) and sends whose order is not listed yet or whose outcome is unknown and not acknowledged. Without it a leg that reduces gets the warning `also_closing` for those. If such orders close more at the send than at the review, and the position does not cover them all, the order is refused. `closes` with a `… to Open` leg, a bracket or a change is refused. One order cannot have the same instrument in two legs, also not in two spellings.

**The other orders are asked for before a send, too.** tastytrade's report of an order placed or changed somewhere else may never arrive. So for an order that takes from a position or must only close, for a bracket and for a change, the server reads the account's complete list of live orders (`GET …/orders/live`, every page) twice: for the review and right before the send. It asks in this order: the list; once all of it has answered, the positions; then the brackets over them; and last the order that a change is for. A sale that still works when the list is read is counted, one that filled before is already out of the positions, and one that fills between the two is in both, which refuses the order. The other way round it could be in neither. A bracket's exit that fills after the positions were read was in the list as working, or is filled in the bracket's answer; either refuses the order. What only tastytrade can show is whether its positions already have a fill once its list no longer has the order. What the list has is merged into the account like any other read, and all checks count it. If the list cannot be read, or not all of it, the review is refused and nothing is sent ("Could not read the live orders of account …"). The list can be behind an order just sent or changed: one that it leaves out is uncertain and read by itself (see below), and if it is or may be in a symbol of this order, the review or the send waits for that one read and then goes by its answer. An order that only opens does not ask for the list. Neither does a cancel, and a list that leaves its orders out while it asks for them itself never holds it back.

**What the entry of a bracket has filled is for its exits to close**, whatever the instrument, from the moment it filled, also while they are still `Contingent` because the entry works on: once it completes they close all of it. So for a leg that takes from the position the bracket reserves, by whatever name the client asks (`closes` or not, as above), the smaller of two quantities: what its entry filled less what its exits already closed, and the most that one of its exits that is not done can still close. It never reserves less than that exit can close beyond what the entry can still fill (nothing, once the entry is done): when one exit fills in part, the other may still close its whole size. The exits count once, not each. Of a bracket for 2 that has bought 1, that 1 cannot be closed by another order; of 3 held, 2 can. With every exit done, nothing is reserved. An exit that already works also counts as the working order it is (above), never both. The server reads the bracket's orders from tastytrade right after the list of live orders and the positions, at the review and again before the send. What the entry filled includes every order it replaced, back to the first. If the bracket cannot be read, or one of those orders is missing or does not say how much of it remains, or the outcome of sending the bracket is unknown and not acknowledged, how much it filled is not known and the order is refused. If the answer lists no exit at all, all that the entry filled is reserved. The error says what works: `Cancel bracket #… first` (changing it does not free anything).

For a change, neither the order itself nor any other working order counts: it closes no more than before. Only what a bracket reserves does, unless the order is part of that bracket: a change that would use it up gets the warning `also_closing`, as a new order does, and is refused if it must only close. The rule about the position is the same, and **a change keeps what its order is for**. An order that closes (`… to Close`, the exit of a bracket, or one whose last review said that it reduces or closes, so also every `closes: true`) must still only close, at the change's review and at its send: with the position gone or smaller than the order the change is refused, and the error says that the order can be cancelled instead. The entry of a bracket passes the checks of a new bracket again: it takes from no position (a future's opens from flat), and no order outside its bracket works in the symbol. The server knows this from the order's bracket tag and from the intents it stored, so also after a restart and for a change of a change. Of an order entered elsewhere it knows only the tag; without one the review states what the change does to the position as it is, and the rule above holds that. An exit still `Contingent` has no position yet, so its change has no `effects` and is not sent; review it again once the entry has filled.

What the server cannot close is the time between that check and tastytrade working the order: a fill there (also of an order placed in tastytrade's own app) can still turn a close into an opening order. By default tastytrade does not refuse a `… to Close` with nothing to close: [its documentation](https://developer.tastytrade.com/docs/concepts/orders-and-order-types#openclose-correction) says that it changes the leg to `… to Open` and routes it, and that the dry-run only warns (`closing_with_no_position`). So a single order (not a bracket) with a `… to Close` leg in a stock, an option or a future option carries `"advanced-instructions": { "strict-position-effect-validation": true }`, in the dry-run and in the send: tastytrade then rejects it instead. An order that also has `… to Open` legs, a roll, carries it too and is rejected whole when there is nothing to close. A close still waiting to be sent from before the server did this is refused at its send and must be reviewed again. The exits of a bracket and a change do not carry it, and a future's plain `Buy`/`Sell` carries nothing tastytrade could refuse by. **Only the broker can answer, in tastytrade's certification environment, never on a live account:**

- **Does tastytrade support a close-only (reduce-only) instruction for outright futures?** Its public documentation names none for a plain `Buy`/`Sell`, only the account flags `is-futures-closing-only` and `is-risk-reducing-only`, and does not say whether `strict-position-effect-validation` works for a future's `Sell to Close`. Hold one future, send `Sell to Close` for 1 with it through `POST /accounts/{account}/orders/dry-run` and then `/orders`, and compare it with the same request while flat. If it is accepted while long and refused while flat, closes of futures should be sent with it.
- **What does `strict-position-effect-validation` do in an order with several legs?** The documentation says that the order is rejected instead of corrected, not how it judges each leg. Dry-run a roll (`Sell to Close` one option, `Sell to Open` or `Buy to Open` another) with it while the first is held, which must pass, and while flat, which must fail with `closing_with_no_position_error`. It may also refuse a `… to Open` leg in an instrument held on the other side (`illegal_open_or_close_against_…_position_error`), which without it is corrected.
- **Do the exits of an OTOCO and a change accept it?** The reference of `POST …/complex-orders` lists the field on each order, but does not say when it is checked, and an exit has no position yet when it is placed. That of `PUT …/orders/{id}` does not list it, nor say whether a changed order keeps it. Dry-run an OTOCO for a stock with it on both exits, from flat, and see whether it is accepted and still refuses an exit whose position is gone when it triggers. Then change the price of a close that carries it and read `advanced-instructions` in the new order.
- **Does `GET /accounts/{account}/positions` already include a fill once the order is reported `Filled`?** The checks above take it so: a fill the server knew of before it asked is assumed to be in the answer. The simulator changes both at once, so it cannot show a lag. Fill a market order, ask for the positions as soon as the account stream or `GET …/orders/{id}` says `Filled`, many times, and compare. If the positions can lag, a review must wait until they show every known fill.
- **Does a changed exit of a bracket still cancel its sibling?** The documentation has rules for replacing an order that belongs to an OTOCO, also once its trigger has filled, and the help centre says to replace either order of an OCO or OTOCO in place; the simulator therefore keeps the new order in the group. That the pair stays linked is not said word for word. Place an OTOCO, let its entry fill, change the take-profit through `PUT /accounts/{account}/orders/{id}`, and confirm that the new order has the same `complex-order-id` and that filling it cancels the stop.
- **What `remaining-quantity` does a waiting exit report after its entry filled in part?** The reserve above takes it as all that the exit can still close; if it were 0, or only the part that filled, while the exit waits, too little could be reserved. The simulator reports the full size. Place an OTOCO for 2 futures, let its entry fill 1, and read both exits in `GET /accounts/{account}/complex-orders/{id}`.
- **Is an exit made smaller when its sibling fills in part?** The server takes it that it need not be, and reserves what the sibling still says it can close. In the simulator it is not. Let an OTOCO for 2 futures fill, let the take-profit fill 1, and read the stop's `quantity` and `remaining-quantity`; also while the entry still works, if an exit can fill then.

**A cancel's `summary`** says everything it takes away: "Cancel order #…" or "Cancel complex order …: n open orders", then one line for each open order, starting with its id: its role in its group, every leg with what is left of it, type, limit and stop price, time in force with its date, and status. For a cancel of a whole bracket whose entry has filled, wholly or in part, whether it still works or not, a line after them says how much of it filled and that after this cancel that position is without the exits listed. It does not say that they work already: while the entry has only filled in part they can still be `Contingent`, as their own lines show. Then the account. A cancel of one exit of a bracket has that line too ("… is without this exit"). Clients show these lines as they are. An agent's approval request carries the same lines, and for any action also the review's warnings (`Warning: …`).

**A reviewed cancel ends what its review listed, or less of it, or nothing.** The review of `orders.prepareCancel` and `orders.cancelAgain` keeps what it said: everything each listed order's line means (id, role in its group, legs, type, prices, time in force, whether it works, waits for another order, or is being cancelled or replaced, and what tastytrade's reports of it disagree in, with every leg the last one left out), its filled quantities, the line of each filled entry, what an entry filled (in every leg, also one that its last report leaves out) also when that was nothing, and the groups and orders it read. An exit cancelled alone comes with that line for its group's entry too: its whole group is loaded for that, at the review and again right before sending; if it can't be, the cancel is refused ("couldn't check bracket #… right now"). An entry that the group's answer leaves out counts too, also for a whole group, and the server loads it by itself: tastytrade leaves out one that a price change replaced, of which part may have filled before the change. If tastytrade answers that it does not have that order (404; any other failure refuses), the cancel still goes on: the review gives what it filled "by this server's stored record", or, without a record of how it ended, or with one in doubt, says what it filled at least and that the rest couldn't be read, or, with no fill known, that what it filled couldn't be read. It says the same of an entry of which no report gives the legs, or how much of them is left, and of one in doubt with no fill known. The check right before sending does the same, so another answer by then, or a fill heard of meanwhile, needs a new review. Right before sending, the server loads the orders again (nothing is sent if it cannot), makes the review again from that answer and everything known since, and compares the two. Only one difference may still be sent: a listed order has less left to fill, or none because it filled completely while another still works. The cancel then goes out for what is left of the list, and its result says what filled. (How far a working order got, `Received`, `Routed`, `In Flight` or `Live`, is no difference. An exit that was `Contingent` and now works is one.) Any other line that is new, changed or gone refuses the intent for good: an order that joined the group, one that was changed, has another role in its group, started to work or is being cancelled by someone else, whose reports disagree since, disagree in something else or agree again, is not found or ended without filling completely (it may have been replaced), nothing left open, an entry that filled as the review did not say, or a group, or an order of the review, that isn't found any more. So the first fill of a bracket's entry refuses once, as there is now a position that would be left without its exits, and so does a fill that is only heard of after the entry ended; further fills of an entry the review listed with its first ones are only less left. The `error` says what is different now, and the client prepares a new review for the owner to look at. An agent's cancel is reviewed the same way, and a change is too: the server makes its review again and refuses any difference, fills included. An agent's review of either also covers every order in the group, also in one that is only known since, for the instrument types it may act on. Every cancel of a device is reviewed: the one-call `orders.cancel` was removed, and is refused with `bad_request`.

**Another cancel after an unknown one** is an explicit device action, never an agent's, never automatic and never part of cancelling everything. A complete recheck that began after it became unknown records which of its orders it showed working (orders of its group, also ones that came to the group since). A failed or partial recheck does not count. An order stops counting as soon as anything the broker sends says that it filled, ended or is being cancelled, whatever the time stamp of that report, also if a newer one already said it works or it goes back to working, and when another cancel of it is sent; only another complete recheck puts it back. The server keeps this in memory only, so taking it back never waits for the database, and after a restart it takes a new complete recheck. The same holds for a cancel tastytrade answered but whose order does not show it. `cancelAgain` on the intent lists the cancels that may be sent again now, and it is the one rule for what can be asked for: nothing else is accepted. If every open order counts, that is one choice without an `orderId` (the whole group, or the one order); otherwise one per order that counts, with its `orderId` (`orders` says which orders each is for). The review of one exit loads its whole group: if that shows that an order the recheck did not show is done, every open order counts, and the choice is the whole group from then on. An order that a later unknown cancel is about is listed there. It is absent when there is nothing to choose, and agents never see it. So the owner always has a reviewed way to cancel an order that still works. `orders.cancelAgain` returns a new reviewed cancel for one of these choices (anything else is refused, and the message names the choices there are); it is linked by `resendOf`, whose `summary` starts by saying that the earlier outcome is unknown and that this sends another one. Clients show that summary and ask before `orders.submit`. The list is needed but never enough: for the review, and again right before sending, the server loads the orders from tastytrade and refuses unless that answer, by itself and together with everything known, shows every order of this cancel working (not being cancelled, ended, filled or missing). It also checks the list again right before sending, and refuses if the open orders are not exactly the ones reviewed or the choice is gone. One is sent per order and recheck; if its outcome is unknown too, the same rule applies to it. Both intents stay in the history and settle from the same evidence.

1. **Preview** (`orders.preview`). The server validates the order (GTD needs a future date; brackets v1 are single-leg *opening* entries with exits on the right side; …), resolves aliases (`/ES` → the front month), normalizes decimals, and **freezes the exact tastytrade request** with `external-identifier: td-<intentId>`. It dry-runs that request (required for place, bracket and replace; a malformed dry-run answer is an error, never a pass) and stores the intent: account, environment, principal (device or agent), operation, target order, the dry-run, expiry (120 s by default, `orders.intentTtlSeconds`). The answer is the `OrderIntent` the client renders: `request`, `summary`, `effectivePrice`, `warnings`, `dryRun`, `expiresAt`. A replace is reviewed against a fresh fetch of the original (`POST …/orders/{id}/dry-run`); a partially filled order cannot be changed. A bracket is reviewed only on a position that includes every fill the server knows of in the entry symbol: the server reads the positions from tastytrade for it, and refuses (`bad_request`) when they cannot be read, when a fill in the symbol is heard of meanwhile, or when that answer and the account's own position differ. Its entry must never close (part of) a position, whatever the instrument and also with an explicit `… to Open` action: a buy is refused while either of the two shows a short, a sell while either shows a long; the send checks it again. `submit: true` reviews and sends in one action and is refused in production.
2. **Submit** (`orders.submit {intentId, accountNumber}`). The server sends exactly the stored request. In order: unknown intent / other principal → `not_found`; account mismatch or a `request` that differs from the frozen one → `bad_request` (nothing sent); **an intent already decided returns its stored state** (before any rate limit or expiry check, so retries are free); rate limit; expiry. Then **everything that awaits, first**: a fresh OAuth token for the mutation and the broker lookups (the current original of a replace; the open orders of the group a cancel is for; the list of live orders for a bracket, a change and any order that takes from a position; after it the positions, for a bracket, for a plain futures order and for any order that takes from a position). Then the **final dispatch boundary**, synchronous up to the send: reauthorization (fresh device permissions or agent settings, scope and approval, read-only, the account's tastytrade `authority-level`, the same tastytrade session generation and environment, expiry), the account must be **synchronized** (loaded, last resync ok, account stream acknowledged, no ambiguous position), the order's facts (a replace's original is still Received/Routed/In Flight/Live, unfilled, also by the fills recorded here, and materially unchanged; a group cancel's open orders, those in the answer just read and any other known of by now, are the ones its review listed: one more, one missing or one replaced refuses it, and the `error` names it (a reviewed one may have less of them left, see above); a cancel or a change of one order is refused in the same way when the order turns out to be in another complex order than at its review, or an open order its review did not know of is in that one, and an agent's when that brings an instrument type its review did not have; for a bracket, no fill in the symbol was heard of since the review, from any answer or message, its position is unchanged here, in that lookup and in tastytrade's latest answer to anybody, and the entry would not reduce it, and there are no working orders or in-flight intents in the symbol), and for agents the instrument types (for a cancel, of every order it may reach by now), a fresh quote and the premium cap. Then the **durable claim**: a conditional `reviewed → dispatching` update in one SQLite transaction (`synchronous=FULL`). Waiting for its write lock can take seconds, so everything in the final dispatch boundary is **decided again inside it**, from fresh reads, and for agents the actions of the last minute are counted; a refusal there answers like the earlier one, and an intent that expired or was sent by another process meanwhile answers with its stored state. The send starts in the same turn (the token is not refreshed after the claim: without a ready token the intent is `refused`, nothing sent). Only the caller that wins the claim transmits; if the claim cannot be written, nothing is sent. Permission, read-only and synchronization failures leave the review usable (until it expires); facts about the order refuse it for good (`outcome: refused`).
3. **Result.** The broker's answer is validated per endpoint and correlated with what was sent: `acknowledged` needs the order (or complex order) id, the account we sent to and our external identifier (a replace must answer with a *new* order; a cancel must answer with the target order); anything that does not correlate is *unknown*. Dry-runs need a numeric buying-power effect and the order (or bracket trigger) on the expected account. `rejected` = 4xx; `unknown` = network error, timeout, 5xx, redirect, unreadable or uncorrelated body. Evidence the account stream already delivered (e.g. a `Rejected` that beat the HTTP answer) is folded in before the result is persisted and published. If that write fails after tastytrade answered, the caller still gets the answer, an `alarm` goes out, the write is retried until it works (the answer is merged into the intent as it is by then, so newer evidence stays; until then the intent is `pending`) and reconciliation settles it; no bookkeeping failure after the answer ever becomes an error for the caller.
4. **Reconciliation.** `unknown` intents (and any left `dispatching` by a crash) are never resent. The reconciler looks for positive evidence: an order with our external identifier in the account stream, or in REST scans of live orders and history from the submission date (US/Eastern, one day of overlap), **every page**, each list used on its own (a failed list contributes nothing, the other still counts). A match in `Rejected` means rejected. Several orders with our identifier raise an alarm, whether they show up together or one by one, also after the intent is done (the exits of our own bracket do not count). A scan that could not see every page is never "not found" (pages must be the ones asked for, totals must not change while paging, no order may appear twice); even a complete scan without a match leaves the intent `unknown` (with `lastCheckAt`, `lastCheckComplete`). Acknowledging it hides the warning on that device only. Polling is every 5 s for 10 minutes, then every minute; scans are coalesced per account and resume after a restart. Unresolved intents are recovered at startup with **no age cutoff**; the in-memory watch list is a bounded window onto the database that always admits unknowns first. Every order in any broker answer, page or stream message goes through one function, which records its legs and fills, applies its newest version to every intent about it, checks for duplicates and withdraws an offered cancel once an order has ended. The simulator's order book starts empty, so a server that starts on it first removes the simulator's intents, legs and fills of earlier runs. Its order numbers go on from those runs and never repeat, so a request repeated after the restart finds no order. (They start at 1,000,000: lower numbers belong to servers from before these numbers were kept, which may have run on the same database.)

   Versions of one order merge by one monotonic policy, in the account (intents follow it): terminal beats working, whichever is newer or came first; otherwise newer `updated-at` wins; equal or missing timestamps go to the further-along status; two different terminal statuses with equal or missing timestamps are a conflict (keep, refetch). The first report after a restart is compared with the saved version in the same way. Quantities do not depend on which version wins: the server records the most each order leg was ever seen to have executed, in any answer or stream message, and every intent that lists the order shows that as `filledQuantity`, finished intents too (they are published again when it rises).
5. **Lifecycle.** Accepted intents follow the broker: fills, late rejections, a replacement aborted by a fill of the original, cancels that race a fill. An outcome worked out from the orders rather than from tastytrade's answer to the request (`broker.inferred`) is worked out again when they change, with its `error` and `broker.rejectReason`; a known fill always beats a rejection, whoever reported it and also after a restart: the outcome is then `accepted` without a reject reason. The server stores only the status tastytrade reported last and the most each leg was ever seen to fill; every status it sends (an intent's `broker`, `account` snapshots, `account.todayOrders`, the agents' tools) is worked out from those two on every read: an order that filled completely is `Filled`, whatever was reported last, and any other keeps its reported status. `broker.status` is for people and names a partial fill of a finished order (`Rejected, 1 of 2 filled`); compare `broker.orders[].status` instead. Fill prices are not on record: a leg's `fills` are those of tastytrade's last report and can add up to less than what executed. Clients show a fill price only when they cover it (`fillPrice` in `packages/core`; for several legs, the net of one spread, and only when whole spreads of one instrument type executed on the order's own `priceEffect`), and `get_orders` says when a leg's are partial (`fillsNote`). Its `working` leaves out an order once tastytrade took on the one in its place, however late the old one's own end is reported, and wherever the old one is still listed its `status` names the new one, and it is neither `cancellable` nor `editable` (`packages/core/src/replaced.ts`). The checks of a close go on counting it until that end is reported: it may have filled more than is known. A bracket stays watched until its whole group (trigger and every exit) is known. Cancels are asynchronous (`Cancel Requested` first). **A cancel attempt is kept apart from its result**: an unknown cancel becomes acknowledged only on `Cancel Requested`/`Cancelled` of its target (for a complex order: of every component), and a cancel tastytrade answered stays `unknown` (dispatch `acknowledged`, `error` says so) until its targets show it. Targets are exactly the orders the cancel's review listed: those open then. They decide what it did, and nothing read later adds one; members already done at review never count. But a group cancel is settled only when the group is: any other order that came to the group since (`role: "member"` in `broker.orders`), or that took the place of one of its orders outside the group (`role: "replacement"`, which this cancel cannot reach), keeps the outcome `unknown` without a `cancelResult` while it is open, with an `error` that names it, and if it filled the outcome is `settled`, never `accepted`. `broker.cancelResult` says what happened to them, also when the cancel was `rejected` (e.g. because the order had just filled; its targets are read at once then and followed like those of an accepted one): `requested` (every one still open is `Cancel Requested`), `cancelled`, `filled` (all of it filled, whatever status it ended with), `partial` (one order, filled in part: its status in `broker.orders` says how the rest ended), `mixed` (the orders ended differently, not necessarily with a fill: `broker.orders` says how each did), `other`.

Outcomes (`OrderIntent.outcome`): `reviewed`, `pending` (being sent), `accepted` (see `broker.status`, and `broker.cancelResult` for cancels), `rejected`, `refused` (nothing sent), `expired`, `denied` (dry-run failed or approval rejected), `unknown`, `settled` (a cancel whose request had an unknown outcome but whose targets are all done: the exposure is known from `cancelResult`, the attempt is not and no longer matters; or one tastytrade acknowledged after which an order it did not list filled). Summaries show prices exactly as frozen (2 to 8 decimals), since agents' approvals and the desktop's Touch ID prompt are built from them. The three underlying dimensions are `review` (reviewed, approved, expired, denied), `dispatch` (dispatching, acknowledged, rejected, refused, unknown) and `broker` (statuses, ids, fills, reject reasons, original/replacement ids).

**Keeping Working current.** A first stream report of an order placed or changed elsewhere can be lost. About once a minute the server reads every page of each signed-in account's live orders, even in read-only mode and with no local orders. It spreads accounts across the minute and skips one while it synchronizes or another live list is being read. The usual merge and single-order checks below apply. The result reaches both the apps' `account` snapshots and the agent's `get_orders`.

After three consecutive failed or incomplete live lists for an account, `status.account` shows `error` on an otherwise connected stream and `accountError` names the affected accounts. `status.staleOrders` maps each affected account number to its last complete read in Unix milliseconds, or `null` if none. Both apps show “Orders may not be current” above that account's orders, with the time in the device's local clock when known. The next complete live list clears that account's warning. The warning alone never prevents an action, including a cancel.

**When an account is unavailable.** Nothing is sent for an account from a stream disconnect until the REST resync after the next acknowledged subscription has succeeded (a failed or an older resync does not count). The account store keeps tastytrade's last report of an order and reads what executed from the server's record, whichever version wins, whatever answer or earlier session showed it and also after the order left the live list; when that record grows, the account is published again; `account.todayOrders` merges into it like any other read and returns what it then holds, so it always agrees with the `account` snapshot; with the same status and equal or missing timestamps, the version showing more execution wins. An order in conflict (two states, nothing to order them) makes its account unavailable, cancels included, until it is settled: by a newer version, by a first read that confirms the version we kept, or by two reads in a row that agree on status and fills, whichever version they show. Only reads requested after the last thing heard of that order count, never a stream update, and never one older than the newest `updated-at` in any version of it. The order is read again until then, at a pace that slows from 2 seconds to 1 minute; a resync and each list an explicit recheck fetches count as reads too. A conflict does not end because its order leaves the live list. When it is settled, every intent about that order takes the settled version, finished cancels included. **An order missing from a list is asked for, not dropped.** No complete list of the live orders, of a resync or of a check, ends a working order that it leaves out: it may be outdated, or the order may have ended. Unless the stream or an answer to our own request told of that order after the list was asked for (which came first is counted, not read from a clock), it is uncertain, stays listed, and is read by itself, at most four at a time, as often as it takes. No time settles it, and no row of the order history that says it still works. The first complete list after a restart or a new login is treated the same way: every order that was saved as working, wherever it came from, and that this list leaves out is listed as uncertain and read by itself; until that list, those orders count as they did when they were saved. What settles it: a read of that order or its group asked for since, a later complete list of the live orders that has it, the stream, an answer to our own request, or any report that it ended. If tastytrade has no such order (404), it is no longer listed. That frees nothing for another close: a list and a read of that order can both lag behind, so the order goes on counting in every check before a send, whoever placed it and also after later lists, a new login or a restart, until a report says how it ended or a day has passed since that answer. One that was sent from here goes on counting after that day too, by its intent, until a report says how it ended. With an order that it was to replace it counts as one. Its record then has `notFound`, which goes when it is reported again, and an order that it was to replace counts as not replaced, unless some of the new one had filled. Until the answer, the order it was to replace is listed too if a list has it, as one of which it is not known whether it still works. One that is no longer listed gets listed again only through the stream, tastytrade's answer to our own request (unless the order is known to be finished), or a read requested after that resync. The working orders that hold back a bracket include those of accepted intents that are not known to be finished, listed or not. A change, or another cancel after an unknown one, is judged on an answer requested after the last resync, and the record with that answer in it must show that the order can still be changed or cancelled, and not be in doubt (a first cancel asks for no such answer and is refused only when its orders are known to be finished or being cancelled, or their status can't be read: whether any other can be cancelled is for tastytrade to say, whatever `cancellable` shows): if the account resyncs while that answer is out, the submit is refused as `not_connected` and can be repeated. A submit refused for this uses no rate limit (at most one slot if the stream drops while it is being sent), because clients repeat it by themselves; if they give up, they show this reason rather than an unknown outcome.

The REST transport never retries a mutation: no retry after a 401 (the access token is refreshed *before* a mutation instead), redirects are not followed (`redirect: 'manual'`; a 3xx is unknown), body read errors are handled like network errors.

### 2a. Trade keys (Face ID / Touch ID)

The phone app trades only with a second P-256 key, its **trade key**. It keeps that key in the Secure Enclave, bound to the current Face ID or Touch ID enrolment (`kSecAccessControlBiometryCurrentSet`), so every signature needs the owner's face or finger. The server refuses these calls from a phone with `confirm_required` unless the trade key signed them:

- `orders.submit` (place, bracket, replace, and a cancel from `orders.prepareCancel` or `orders.cancelAgain`)
- `approvals.respond` with `approved: true`
- a change that hands trading power to an agent or a device:
  - `agent.update` that turns agents on, turns `requireApproval` off, adds an account or instrument type, raises a limit, or gives permissions that let them do more with orders: `orders:place`, `orders:modify`, and `orders:preview` for agents that may place
  - `agent.token` while agents may place or modify
  - `devices.grant` after which the device can do something it could not do before: place (`trade` and `preview`), replace (`modify` and `preview`), cancel (`modify`), approve an agent's order (`read` and `trade` or `modify`), or administer (`admin`, which can give itself the rest)
  - `server.setReadOnly` with `readOnly: false`

The server decides this with the same rule that allows the action itself. Taking power away needs no signature: rejecting, lowering a limit, removing a permission, a new agent token, read-only on.

**Who needs one.** Every device whose client says `platform: "ios"` when it pairs or signs in, and every device that ever registered a trade key. The server stores that with the device. It holds before the key is set up (the calls above are refused with "Set up Face ID signing…"), after the key is cleared, and across restarts and permission changes; only pairing again starts over. The desktop app needs no trade key and works as before.

This comes on top of every check in "Order intents" and replaces none of them. `orders.preview`, `orders.prepareCancel` and `orders.cancelAgain` only review and never send, so they stay unsigned. What sends without a review is refused for a phone, signed or not, since nobody has seen the order yet: `orders.preview` with `submit: true`.

**Signing.** Each call adds `"confirm": {"nonce": "<16-64 chars of A–Z a–z 0–9 _ ->", "signature": "<b64url>"}` to its params. The signature covers these UTF-8 lines, joined with `\n`:

```
tasty-desk/2
trade
<serverId>
<connection nonce>   hello.nonce of this connection
<deviceId>
<method>             e.g. orders.submit
<request nonce>      confirm.nonce
<tlsFingerprint>     what the client reported at auth, or empty
<canonical JSON of the params without "confirm">
<canonical JSON of the content>
```

Canonical JSON: keys sorted, undefined members dropped, no whitespace. The **content** is what the call is about, so the signature authorizes that order and not just an id. The client takes it from what it showed the owner; the server builds it from its own records and never reads it from the request:

| Call | Content |
| --- | --- |
| `orders.submit` | of the stored intent: `env`, `accountNumber`, `operation`, `targetOrderId`, `targetComplexOrderId`, `externalIdentifier`, `request` (the exact tastytrade request), `summary` (the lines it was shown with: of a cancel, every order it ends), `effects` (what it does to each position) |
| `approvals.respond` | of the pending `AgentApproval`: `id`, `title`, `lines`, `env`, `intentId`, `accountNumber`, `operation`, `targetOrderId`, `targetComplexOrderId`, `request` |
| `agent.update`, `agent.token` | `env`, `settings` (all agent settings before the change), `tokenHint` |
| `devices.grant` | `env`, `deviceId`, `name`, `permissions` (before the change) |
| `server.setReadOnly` | `env`, `readOnly: true` (before the change) |

So one signature is good for one request, about one exact order in one account or one exact change, on one connection, once. A nonce counts as used as soon as it arrives, whether or not the signature is valid. The trade key is read from the device's stored record when it is checked, and once more at the dispatch boundary: if it was registered, replaced or cleared meanwhile, nothing is sent. An agent's approved order depends on the trade key of the device that approved it in the same way. A change of trading power is checked again in the same way, together with what it changes.

The audit log gets a `trade.confirmed` row for every signed call, and a `denied` row for a refused one. The signature itself is never logged.

`TastyDeskClient.submitConfirmed`, `approveConfirmed` and, for the rest, `confirmedCall` build all of this. They send once. `not_connected` means nothing was sent; after `connection_lost` or `timeout` the outcome is unknown until the server reports the intent. An intent that was never sent becomes `expired` after its TTL, which `intents.get` reports too.

**Registering.** `device.setTradeKey {publicKey, proof, previous?}`, where `proof` is the new key's signature over

```
tasty-desk/1
trade-key
<serverId>
<deviceId>
<publicKey>          the new trade key, SPKI base64url
```

Replacing a trade key needs `previous`, the old key's signature over the same payload. If the old key is gone (Face ID was set up again), another admin device calls `devices.clearTradeKey`, or the owner runs `tdsrv devices trade-key-reset <id>` on the server. A device cannot clear its own trade key, or it could register another one without the old key's consent.

## 3. Events

```
server → {"t":"evt","name":"account","data":{AccountSnapshot}}
```

| Name | Data | Sent to |
| --- | --- | --- |
| `status` | `ConnectionStatus` | everyone |
| `account` | `AccountSnapshot` of **one** account (`accountNumber`; `epoch` identifies the server's tastytrade session; `seq` bumps per change and `generation` per REST resync, both comparable only within one `epoch`; `loaded`) | everyone; clients show the account they selected. A client's cached copy never outranks the first snapshot from the server |
| `intent` | `OrderIntent` whenever it changes | everyone |
| `alarm` | `ServerAlarm` (`level`, `message`, `intentId?`) | everyone |
| `candles` | `{key, snapshot, candles, partial?}`; `partial`: the history may be incomplete (truncated, or cut off by a quiet period rather than an explicit end) | subscribers (`key` = `SYM{=5m}` or `SYM{=5m,tho=true}`) |
| `timesales` | `{symbol, items}` | subscribers |
| `approval` | `AgentApproval` | devices holding the needed permission |
| `approvalDone` | `{id}` | devices that were asked |
| `agentStatus` | `AgentStatus` | everyone (`canAdmin` per device) |
| `device` | `DeviceInfo` | the device whose permissions changed |
| `job` | `JobUpdate` (`running` with `progress`, then `done`/`error`/`cancelled`) | the device that started it |
| `userState` | `UserStateEntry` | every connection except the one that wrote it |
| `watchlists` | `{lists, rev}` | every other device, after a `watchlists.set` |
| `metrics` | `MarketMetrics` of one symbol (v2.1) | connections subscribed to that symbol |
| `surface` | `VolSurface` (v2.1) | connections subscribed to that surface |

## 4. Binary quote batches

Quotes use the same packed format the desktop has always used between its processes, with **symbol ids scoped to the connection**:

```
offset  size  field
0       1     kind = 1 (quote batch); clients ignore unknown kinds
1       1     flags: bit 0 = reset (drop the id table first)
2       2     reserved, 0
4       4     N = byte length of defs (uint32 LE)
8       8     batch timestamp, ms epoch (float64 LE)
16      N     defs: UTF-8 JSON [[id, streamerSymbol], …], absent when N = 0
16+N    pad   zero bytes to the next multiple of 8
…             float64 LE: repeated [id, mask, value per set bit in ascending bit order]
```

Mask bits (`QF_*` in `packages/core/src/quoteCodec.ts`): 0 bid, 1 ask, 2 bidSize, 3 askSize, 4 last, 5 lastSize, 6 change, 7 volume, 8 open, 9 high, 10 low, 11 prevClose, 12 dayClose, 13 openInterest, 14 iv, 15 delta, 16 gamma, 17 theta, 18 vega, 19 rho, 20 theo, 21 ts (no value: take the batch timestamp). The first batch on a connection has `reset`. Ids are reused after an unsubscribe, always re-announced in `defs` before use.

**A NaN value clears the field** (v2). The server sends it when DXLink reports a side as gone (non-finite) and, for bid, ask and their sizes, for every symbol when its DXLink connection drops: a client never keeps showing a price from a dead feed. The server values market orders only from a guarded executable side (ask to buy, bid to sell) of the current DXLink connection: real-time entitlement (not delayed), a valid exchange `bidTime`/`askTime` (no fallback to arrival time; default max age 5 s, `orders.quoteMaxAgeMs`), and a book that is not crossed; never the last trade. Display quotes are separate.

## 5. Heartbeat, reconnect, backpressure

- The server sends `{"t":"ping","ts":…}` every `heartbeatMs`; clients answer `{"t":"pong","ts":…}` and also ping the server. The server drops a connection silent for 3 intervals (4408); the reference client reconnects when the server is silent for 2.5.
- Reconnect with exponential backoff and jitter (30 s base after a 4429). After reconnecting, replay every subscription; the first quote batch resets the id table.
- Do not reconnect after 4400, 4401 or 4403: the device needs the user (re-pair, update, or it was revoked).
- **Backpressure.** Above 256 KiB of unsent data the server treats a connection as congested: quotes are coalesced per symbol (only the latest value of each changed field is kept), candle updates are merged by bar, T&S keeps the latest 1,000 prints per symbol, and `status`/`agentStatus`/`device` keep only the latest value, `account` the latest per account and `intent` the latest per intent (held events are keyed by what they describe, never by event name alone). What is held is bounded by what the client subscribed to. At 8 MiB the server closes the connection (4009) and the client reconnects.

## 6. Close codes

| Code | Meaning | Client should |
| --- | --- | --- |
| 4001 | server shutting down | reconnect |
| 4009 | too slow (send buffer full) | reconnect |
| 4400 | bad request / unsupported protocol | stop; update the app |
| 4401 | auth failed (unknown device, bad signature, wrong code, TLS mismatch) | stop; re-pair |
| 4403 | device revoked | stop; re-pair |
| 4408 | heartbeat timeout | reconnect |
| 4413 | frame too large | fix the client |
| 4429 | rate limited | back off, reconnect later |
| 4500 | server error | reconnect |

Revoking a device (`tdsrv devices revoke`, or an admin device) closes its live connections with 4403 within half a second. Every request, approval and dispatch is checked against the stored device record, so a lowered permission counts from the next one; the `device` event follows within half a second. When `read` is taken away or given back the connection is closed with 4001 instead: reconnect as usual.

## 7. MCP

Agents use `POST /mcp` on the same listener (Streamable HTTP, stateless, JSON responses) with `Authorization: Bearer <token>`. It answers 404 while agent access is off. Tools, permissions and guards are listed in the README. Agents use the same intents: `preview_order` returns an `intentId`; `place_order {intentId, accountNumber}` sends it. Approvals push an `approval` event naming the intent (`intentId`, `accountNumber`, `operation`) to devices with the needed permission and wait up to 60 s; a retried call joins the pending approval. Right before sending, the server re-checks the approving device (not revoked, still has the permission), the agent settings, the account being enabled for agents, the instrument types of every leg (for a cancel or a change, of every order it may reach), the premium cap of every order of a bracket, and the token. A call acts as the agent whose token it was admitted with, and intents are bound to that token: after a new token, both fail. An approval that arrives after `expiresAt` is refused. One that cannot be recorded counts as rejected. The actions-per-minute limit is decided at the send, from the agent sends on record, so a slow send, a restart or a new token does not get around it. Revoking a device does not change the agent token; `AgentStatus.tokenMayBeKnownTo` lists the revoked devices that could have copied it, until `agent.regenerateToken`.

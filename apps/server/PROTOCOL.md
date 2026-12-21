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
server → {"t":"hello","protocol":1,"minProtocol":1,"server":{"id":"<serverId>","name":"…","version":"0.2.0"},"nonce":"<32 random bytes, base64url>"}
client → {"t":"auth", …}   or   {"t":"pair", …}
server → {"t":"ready", …}  or   {"t":"error","code":"4401","message":"…"} and close
```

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
{"t":"pair","protocol":1,"code":"7KQ2M-9XD4P","publicKey":"<b64url SPKI>","name":"Ada's MacBook",
 "signature":"<b64url>","tlsFingerprint":"<hex, optional>","client":{"name":"Tasty Desk","version":"0.2.0","platform":"darwin"}}
```

The code comes from `tdsrv pair` (Crockford base32, 10 characters, single use, 10 minutes by default; the server stores only its SHA-256). The server checks the signature **before** spending the code, then registers the device with the permissions the code carries (default `read`, `preview`). After 20 wrong codes, pairing is locked until the owner runs `tdsrv pair` again. Auth and pairing attempts are rate limited per client IP.

A pairing link bundles everything: `tastydesk://pair?url=<server url>&code=<code>&fp=<cert sha256 hex>&name=<server name>`. `fp` is present for self-signed certificates; the client must then pin it.

### Auth (every later connection)

```json
{"t":"auth","protocol":1,"deviceId":"dev_…","signature":"<b64url>","tlsFingerprint":"<hex, optional>","client":{…}}
```

### Ready

```json
{"t":"ready","protocol":1,"paired":false,"heartbeatMs":15000,
 "device":{"id":"dev_…","name":"…","permissions":["read","preview"],"createdAt":"…","connected":true},
 "status":{ConnectionStatus},
 "features":["chain.enriched","market.metrics","analytics.surface"]}
```

`features` (v2.1) lists additive capabilities; absent on older servers.

## 2. RPC

```
client → {"t":"req","id":7,"method":"symbols.resolve","params":{"input":"AAPL"}}
server → {"t":"res","id":7,"ok":true,"result":{…}}
server → {"t":"res","id":7,"ok":false,"error":{"code":"forbidden","message":"…"}}
```

Omit `id` for fire-and-forget calls; the server then sends no response. Clients do not retry calls in general. The two order actions are the exception, because they are idempotent on the server: `orders.submit` (keyed by `intentId`) and `orders.cancel` (keyed by `clientRequestId`). If the connection drops before the answer, the reference client reconnects and sends the **same** call again; the server answers with the stored outcome and never dispatches twice.

Quote subscriptions carry at most `MAX_SUBSCRIPTION_BATCH` (1,000) symbols per request; larger sets (including the replay after a reconnect) go out as several acknowledged requests. Each connection's quote interest is a set: re-sending a symbol does not count twice.

Error codes: `forbidden`, `bad_request`, `unknown_method`, `rate_limited`, `read_only`, `not_connected` (server has no tastytrade session), `not_found`, `internal`. Client-side only: `connection_lost`, `timeout`.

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
| `candles.sub` | `{symbol, period, fromTime, rth}` | read |
| `candles.unsub` | `{symbol, period, rth}` | read |
| `ts.sub` / `ts.unsub` | `{symbol}` | read |
| `orders.preview` | `{accountNumber, operation?: place\|bracket\|replace, order? \| bracket? \| (orderId, changes)?, clientRequestId?, submit?}` → `OrderIntent` | preview |
| `orders.submit` | `{intentId, accountNumber, request?}` → `OrderIntent` | trade (place, bracket) / modify (replace), checked per intent |
| `orders.cancel` | `{accountNumber, orderId? \| complexOrderId?, clientRequestId}` → `OrderIntent` | modify |
| `intents.get` | `{intentId}` | read |
| `intents.list` | `{accountNumber?, limit?, since?}` | read |
| `intents.recheck` | `{intentId}`: look for evidence of an unknown outcome now | read |
| `intents.acknowledge` | `{intentId}`: the user saw the unknown-outcome warning (kept, not erased) | read |
| `server.setReadOnly` | `{readOnly}` | read to turn on; admin to turn off; never when locked |
| `devices.list` / `devices.grant` / `devices.revoke` | `{deviceId, permissions?}` (`grant` sets the exact list) | admin |
| `agent.status` | – | read |
| `agent.update` | `{patch: Partial<AgentSettings>}` | admin |
| `agent.regenerateToken` | – | admin |
| `agent.token` | – (reveals the MCP bearer token; audited) | admin |
| `approvals.respond` | `{id, approved}` | the approval's permission (trade or modify) |
| `jobs.kinds` | – | read |
| `jobs.start` | `{kind, params}` → `{jobId}` | read |
| `jobs.cancel` | `{jobId}` | read |
| `state.get` | `{prefix?}` or `{keys?}` → `{entries: UserStateEntry[], rev}` (all entries when both are omitted) | read |
| `state.set` | `{key, value}` → `UserStateEntry` | read |
| `state.delete` | `{key}` → `UserStateEntry` (`deleted: true`) | read |
| `market.metrics` | `{symbols: string[]}` (≤ 100) → `MarketMetrics[]` (v2.1) | read |
| `market.metrics.sub` / `.unsub` | `{symbols}` → current `MarketMetrics[]`; then `metrics` events (v2.1) | read |
| `analytics.surface.subscribe` | `{symbol}` → current `VolSurface`; then `surface` events (v2.1) | read |
| `analytics.surface.unsubscribe` | `{symbol}` (v2.1) | read |

Types (`OrderRequest`, `OrderIntent`, `Instrument`, `ConnectionStatus`, …) are in `packages/core/src/types.ts`; params in `packages/protocol/src/wire.ts`. Placements and changes are rate limited per device; cancels have their own, larger budget so getting out is never starved. Every dispatch is audited with the device id.

### User state

`state.*` stores small JSON documents that the owner's apps share: chart drawings, indicators and series type per symbol (`chart/<symbol>`), and later watchlists or preferences. It is **per server**, not per device, so every paired device reads and writes the same values (any device with `read` may, since it is the owner's own UI state, not brokerage data). Writes are last-write-wins.

```ts
interface UserStateEntry { key: string; value: unknown; rev: number; updatedAt: string; deviceId?: string; deleted?: boolean }
```

- Keys: 1–128 characters of `A–Z a–z 0–9 . _ : / -`. Values: any JSON up to 256 KiB serialized. At most 5,000 keys.
- `rev` is server-wide and increases with every write, so a client can drop an event older than what it already has.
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

1. **Preview** (`orders.preview`). The server validates the order (GTD needs a future date; brackets v1 are single-leg *opening* entries with exits on the right side; …), resolves aliases (`/ES` → the front month), normalizes decimals, and **freezes the exact tastytrade request** with `external-identifier: td-<intentId>`. It dry-runs that request (required for place, bracket and replace; a malformed dry-run answer is an error, never a pass) and stores the intent: account, environment, principal (device or agent), operation, target order, the dry-run, expiry (120 s by default, `orders.intentTtlSeconds`). The answer is the `OrderIntent` the client renders: `request`, `summary`, `effectivePrice`, `warnings`, `dryRun`, `expiresAt`. A replace is reviewed against a fresh fetch of the original (`POST …/orders/{id}/dry-run`); a partially filled order cannot be changed. `submit: true` reviews and sends in one action and is refused in production.
2. **Submit** (`orders.submit {intentId, accountNumber}`). The server sends exactly the stored request. In order: unknown intent / other principal → `not_found`; account mismatch or a `request` that differs from the frozen one → `bad_request` (nothing sent); **an intent already decided returns its stored state** (before any rate limit or expiry check, so retries are free); rate limit; expiry; async re-checks (the original of a replace has not filled since review; a bracket's position has not changed); then, with no await in between, **reauthorization** (fresh device permissions or agent settings and approval, read-only, the account's tastytrade `authority-level`, the same tastytrade session generation and environment) and the **durable claim**: a conditional `reviewed → dispatching` update in one SQLite transaction (`synchronous=FULL`). Only the caller that wins the claim transmits; if the claim cannot be written, nothing is sent. Permission and read-only failures leave the review usable (until it expires); facts about the order refuse it for good (`outcome: refused`).
3. **Result.** The broker's answer is classified per endpoint: `acknowledged` (2xx with the order id; a 2xx without one is *unknown*), `rejected` (4xx), or `unknown` (network error, timeout, 5xx, redirect, unreadable body). The result is persisted before it is published; if that write fails after tastytrade answered, the caller still gets the answer, an `alarm` goes out, the write is retried and reconciliation settles it.
4. **Reconciliation.** `unknown` intents (and any left `dispatching` by a crash) are never resent. The reconciler looks for positive evidence: an order with our external identifier in the account stream, or in REST scans of live orders and history from the submission date (US/Eastern, one day of overlap), **every page**, each list used on its own (a failed list contributes nothing, the other still counts). A match in `Rejected` means rejected. Several orders with our identifier raise an alarm. A scan that could not see every page is never "not found"; even a complete scan without a match leaves the intent `unknown` (with `lastCheckAt`, `lastCheckComplete`) until the user acknowledges it. Polling is every 5 s for 10 minutes, then every minute; scans are coalesced per account and resume after a restart.
5. **Lifecycle.** Accepted intents follow the broker: fills, late rejections, a replacement aborted by a fill of the original, cancels that race a fill. Cancels are asynchronous (`Cancel Requested` first); a complex cancel tracks each component.

Outcomes (`OrderIntent.outcome`): `reviewed`, `pending` (being sent), `accepted` (see `broker.status`), `rejected`, `refused` (nothing sent), `expired`, `denied` (dry-run failed or approval rejected), `unknown`. The three underlying dimensions are `review` (reviewed, approved, expired, denied), `dispatch` (dispatching, acknowledged, rejected, refused, unknown) and `broker` (statuses, ids, fills, reject reasons, original/replacement ids).

The REST transport never retries a mutation: no retry after a 401 (the access token is refreshed *before* a mutation instead), redirects are not followed (`redirect: 'manual'`; a 3xx is unknown), body read errors are handled like network errors.

## 3. Events

```
server → {"t":"evt","name":"account","data":{AccountSnapshot}}
```

| Name | Data | Sent to |
| --- | --- | --- |
| `status` | `ConnectionStatus` | everyone |
| `account` | `AccountSnapshot` of **one** account (`accountNumber`, `seq` bumps per change, `generation` per REST resync) | everyone; clients show the account they selected |
| `intent` | `OrderIntent` whenever it changes | everyone |
| `alarm` | `ServerAlarm` (`level`, `message`, `intentId?`) | everyone |
| `candles` | `{key, snapshot, candles}` | subscribers (`key` = `SYM{=5m}` or `SYM{=5m,tho=true}`) |
| `timesales` | `{symbol, items}` | subscribers |
| `approval` | `AgentApproval` | devices holding the needed permission |
| `approvalDone` | `{id}` | devices that were asked |
| `agentStatus` | `AgentStatus` | everyone (`canAdmin` per device) |
| `device` | `DeviceInfo` | the device whose permissions changed |
| `job` | `JobUpdate` (`running` with `progress`, then `done`/`error`/`cancelled`) | the device that started it |
| `userState` | `UserStateEntry` | every connection except the one that wrote it |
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

**A NaN value clears the field** (v2). The server sends it when DXLink reports a side as gone (non-finite) and, for bid, ask and their sizes, for every symbol when its DXLink connection drops: a client never keeps showing a price from a dead feed. The server values market orders only from a fresh executable side (ask to buy, bid to sell) of the current DXLink connection, using DXLink's `bidTime`/`askTime` (default max age 5 s, `orders.quoteMaxAgeMs`), never the last trade.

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

Revoking a device (`tdsrv devices revoke`, or an admin device) closes its live connections with 4403 within half a second.

## 7. MCP

Agents use `POST /mcp` on the same listener (Streamable HTTP, stateless, JSON responses) with `Authorization: Bearer <token>`. It answers 404 while agent access is off. Tools, permissions and guards are listed in the README. Agents use the same intents: `preview_order` returns an `intentId`; `place_order {intentId, accountNumber}` sends it. Approvals push an `approval` event naming the intent (`intentId`, `accountNumber`, `operation`) to devices with the needed permission and wait up to 60 s; a retried call joins the pending approval. Right before sending, the server re-checks the approving device (not revoked, still has the permission), the agent settings, the account being enabled for agents, and the token (intents are bound to the token they were made with).

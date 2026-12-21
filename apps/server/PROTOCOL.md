# Tasty Desk wire protocol (v1)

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
 "status":{ConnectionStatus},"features":["tradeConfirm","watchlists","drawings"]}
```

`features` lists optional capabilities. Older servers omit it; clients must not call a feature's methods when it is missing.

## 2. RPC

```
client → {"t":"req","id":7,"method":"symbols.resolve","params":{"input":"AAPL"}}
server → {"t":"res","id":7,"ok":true,"result":{…}}
server → {"t":"res","id":7,"ok":false,"error":{"code":"forbidden","message":"…"}}
```

Omit `id` for fire-and-forget calls (subscriptions); the server then sends no response. **Clients never retry a call.** If the connection drops while an order action is in flight, its outcome is unknown: the reference client fails it with `connection_lost` and tells the user to check Orders.

Error codes: `forbidden`, `bad_request`, `unknown_method`, `rate_limited`, `read_only`, `not_connected` (server has no tastytrade session), `confirm_required` (a trade-key signature is missing or invalid), `conflict` (a synced write was based on an old revision), `internal`. Client-side only: `connection_lost`, `timeout`.

### Methods and permissions

Each device has a subset of `read`, `preview`, `trade`, `modify`, `admin` (orthogonal: `admin` does not imply `trade`).

| Method | Params | Permission |
| --- | --- | --- |
| `status` | – | read |
| `device.me` | – | read |
| `symbols.resolve` | `{input}` | read |
| `symbols.search` | `{query}` | read |
| `chain.get` | `{underlying: Instrument}` | read |
| `account.snapshot` | – | read |
| `account.todayOrders` | – | read |
| `account.select` | `{accountNumber}` | trade |
| `watchlists.remote` | – | read |
| `quotes.sub` / `quotes.unsub` | `{symbols: string[]}` (streamer symbols) | read |
| `candles.sub` | `{symbol, period, fromTime, rth}` (period: `30s`, `5m`, `1h`, `1d`, `1w`, `1mo`, …) | read |
| `candles.unsub` | `{symbol, period, rth}` | read |
| `ts.sub` / `ts.unsub` | `{symbol}` | read |
| `orders.dryRun` | `{order: OrderRequest}` | preview |
| `orders.dryRunBracket` | `{bracket: BracketRequest}` | preview |
| `orders.submit` | `{order}` | trade |
| `orders.submitBracket` | `{bracket}` | trade |
| `orders.replace` | `{orderId, order}` | modify |
| `orders.cancel` | `{orderId}` | modify |
| `orders.cancelComplex` | `{complexOrderId}` | modify |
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
| `device.setTradeKey` | `{publicKey, proof, previous?}` (see §2a) | read |
| `devices.clearTradeKey` | `{deviceId}` | admin |
| `watchlists.get` | – → `{lists, rev}` | read |
| `watchlists.set` | `{lists, baseRev}` → `{lists, rev}`; `conflict` unless `baseRev` is current | read |
| `drawings.get` | `{symbol}` → `{symbol, drawings, rev}` | read |
| `drawings.set` | `{symbol, drawings}` (≤ 500 drawings, ≤ 256 KiB) | read |

Types (`OrderRequest`, `Instrument`, `ConnectionStatus`, …) are in `packages/core/src/types.ts`. Order params are validated on the server; every order action is rate limited per device and written to the audit log with the device id.

Order safety is the server's job, not the client's: each submission gets a unique `external-identifier`, order POSTs are never retried, and an uncertain outcome (timeout, 5xx) is verified by looking the order up before answering.

### 2a. Trade confirmation keys (biometric)

A device may register a second P-256 key, its **trade key**. The iOS app keeps it in the Secure Enclave bound to the current Face ID / Touch ID enrolment (`kSecAccessControlBiometryCurrentSet`), so every signature with it needs the owner's face or finger. From then on the server refuses every order action from that device (`orders.submit`, `orders.submitBracket`, `orders.replace`, `orders.cancel`, `orders.cancelComplex`, and `approvals.respond` with `approved: true`) unless it carries a valid signature. Devices without a trade key (the desktop app) are unaffected.

Registration, `device.setTradeKey {publicKey, proof, previous?}`: `proof` is the new key's signature over

```
tasty-desk/1
trade-key
<serverId>
<deviceId>
<publicKey>          the new trade key, SPKI base64url
```

Replacing an existing trade key needs `previous`, the old key's signature over the same payload. If the old key is gone (biometrics re-enrolled), an admin device calls `devices.clearTradeKey` or the owner runs `tdsrv devices trade-key-reset <id>`.

Each confirmed call adds `"confirm": {"nonce": "<16-64 chars, single use>", "signature": "<b64url>"}` to its params. The signature covers:

```
tasty-desk/1
trade
<serverId>
<connection nonce>   hello.nonce of this connection
<deviceId>
<method>             e.g. orders.submit
<request nonce>      confirm.nonce
<tlsFingerprint>     what the client reported at auth, or empty
<canonical JSON of the params without "confirm">   keys sorted, undefined dropped, no whitespace
```

So a signature authorizes exactly one request with exactly these params, on this connection, once. The server records `confirmed with trade key` in the audit log and never logs the signature. `TastyDeskClient.confirmedCall(method, params, confirmer, summary)` builds all of this.

## 3. Events

```
server → {"t":"evt","name":"account","data":{AccountSnapshot}}
```

| Name | Data | Sent to |
| --- | --- | --- |
| `status` | `ConnectionStatus` | everyone |
| `account` | `AccountSnapshot` | everyone |
| `candles` | `{key, snapshot, candles}` | subscribers (`key` = `SYM{=5m}` or `SYM{=5m,tho=true}`) |
| `timesales` | `{symbol, items}` | subscribers |
| `approval` | `AgentApproval` | devices holding the needed permission |
| `approvalDone` | `{id}` | devices that were asked |
| `agentStatus` | `AgentStatus` | everyone (`canAdmin` per device) |
| `device` | `DeviceInfo` | the device whose permissions changed |
| `job` | `JobUpdate` (`running` with `progress`, then `done`/`error`/`cancelled`) | the device that started it |
| `watchlists` | `{lists, rev}` | every other device, after a `watchlists.set` |
| `drawings` | `{symbol, drawings, rev, deviceId}` | every other device, after a `drawings.set` |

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

## 5. Heartbeat, reconnect, backpressure

- The server sends `{"t":"ping","ts":…}` every `heartbeatMs`; clients answer `{"t":"pong","ts":…}` and also ping the server. The server drops a connection silent for 3 intervals (4408); the reference client reconnects when the server is silent for 2.5.
- Reconnect with exponential backoff and jitter (30 s base after a 4429). After reconnecting, replay every subscription; the first quote batch resets the id table.
- Do not reconnect after 4400, 4401 or 4403: the device needs the user (re-pair, update, or it was revoked).
- **Backpressure.** Above 256 KiB of unsent data the server treats a connection as congested: quotes are coalesced per symbol (only the latest value of each changed field is kept), candle updates are merged by bar, T&S keeps the latest 1,000 prints per symbol, and `status`/`account`/`agentStatus`/`device` keep only the latest value. What is held is bounded by what the client subscribed to. At 8 MiB the server closes the connection (4009) and the client reconnects.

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

Agents use `POST /mcp` on the same listener (Streamable HTTP, stateless, JSON responses) with `Authorization: Bearer <token>`. It answers 404 while agent access is off. Tools, permissions and guards are listed in the README. Order tools that need approval push an `approval` event to the owner's devices and wait up to 60 s.

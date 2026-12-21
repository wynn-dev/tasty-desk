import type { ConnectionStatus, DeviceInfo, QuoteBatch } from '@tasty-desk/core/types'
import { decodeFrame } from './binary'
import { tradeConfirmPayload, type TradeConfirmer } from './confirm'
import { challengePayload, randomBase64Url, toBase64Url, type DeviceSigner } from './crypto'
import { normalizePairingCode, wsUrl } from './pairing'
import {
  CLOSE,
  ERR,
  FATAL_CLOSE_CODES,
  ORDER_ACTIONS,
  PROTOCOL_VERSION,
  RpcError,
  WS_PATH,
  type ClientInfo,
  type ClientMsg,
  type EventMap,
  type HelloMsg,
  type MethodName,
  type Params,
  type ReadyMsg,
  type Result,
  type ServerInfo,
  type ServerMsg
} from './wire'

/** The subset of the standard WebSocket API the client uses. */
export interface WebSocketLike {
  binaryType: string
  readonly readyState: number
  readonly bufferedAmount?: number
  send(data: string | ArrayBufferLike | ArrayBufferView): void
  close(code?: number, reason?: string): void
  onopen: ((ev: unknown) => void) | null
  onmessage: ((ev: { data: unknown }) => void) | null
  onclose: ((ev: { code: number; reason: string }) => void) | null
  onerror: ((ev: unknown) => void) | null
  /** SHA-256 of the server certificate this socket saw (hex), if the platform can tell */
  tlsFingerprint?(): string | undefined
}

export type ClientState =
  /** not started, or stopped by close() */
  | 'idle'
  | 'connecting'
  | 'authenticating'
  | 'ready'
  /** lost the connection; reconnecting with backoff */
  | 'offline'
  /** the server refused this device (revoked, unknown, bad version): needs user action */
  | 'failed'

export interface ClientOptions {
  /** server base URL, e.g. https://desk.example.com */
  url: string
  signer: DeviceSigner
  /** set once the device is paired */
  deviceId?: string
  client: ClientInfo
  /** default: the global WebSocket */
  createSocket?: (url: string) => WebSocketLike
  /** RPC timeout (ms); order actions get twice this */
  timeoutMs?: number
  log?: (msg: string) => void
}

type Events = EventMap & {
  state: { state: ClientState; error?: string; closeCode?: number }
  quotes: QuoteBatch
  ready: ReadyMsg
  paired: DeviceInfo
}

type Listener<T> = (payload: T) => void

interface Pending {
  method: string
  resolve(v: unknown): void
  reject(e: Error): void
  timer: ReturnType<typeof setTimeout>
}

const OPEN = 1

/**
 * Typed client for a Tasty Desk server, shared by the desktop app and (later)
 * the iOS app. One WebSocket: JSON RPC + events, binary quote batches.
 *
 * - Authenticates by signing the server's challenge with the device key.
 * - Reconnects with backoff and replays every subscription.
 * - Never retries an RPC. If the connection drops while an order action is in
 *   flight, the call fails with `connection_lost` and says the outcome is
 *   unknown, so the caller checks Orders instead of resending.
 */
export class TastyDeskClient {
  private ws: WebSocketLike | null = null
  private listeners = new Map<string, Set<Listener<any>>>()
  private pending = new Map<number, Pending>()
  private nextId = 1
  private attempt = 0
  private stopped = true
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null
  private lastRx = 0
  private heartbeatMs = 15_000
  private _state: ClientState = 'idle'
  private _error: string | undefined
  private _server: ServerInfo | null = null
  private _device: DeviceInfo | null = null
  private _status: ConnectionStatus | null = null
  private _features: string[] = []
  /** this connection's hello nonce and the TLS fingerprint we reported: trade confirmations bind to them */
  private session: { nonce: string; tlsFingerprint?: string } | null = null
  private pairing: { code: string; name: string; resolve(d: DeviceInfo): void; reject(e: Error): void } | null = null

  // desired subscriptions, replayed after every (re)connect
  private quoteSubs = new Map<string, number>()
  private candleSubs = new Map<string, { symbol: string; period: string; fromTime: number; rth: boolean; count: number }>()
  private tsSubs = new Map<string, number>()

  constructor(private opts: ClientOptions) {}

  get state() {
    return this._state
  }
  get error() {
    return this._error
  }
  get server() {
    return this._server
  }
  get device() {
    return this._device
  }
  get status() {
    return this._status
  }
  get deviceId() {
    return this.opts.deviceId
  }
  get url() {
    return this.opts.url
  }
  /** optional server capabilities from `ready` ('tradeConfirm', 'watchlists', 'drawings') */
  get features(): readonly string[] {
    return this._features
  }

  on<E extends keyof Events>(event: E, cb: Listener<Events[E]>): () => void {
    let set = this.listeners.get(event)
    if (!set) this.listeners.set(event, (set = new Set()))
    set.add(cb)
    return () => set!.delete(cb)
  }

  private emit<E extends keyof Events>(event: E, payload: Events[E]) {
    for (const cb of this.listeners.get(event) ?? []) {
      try {
        cb(payload)
      } catch (e) {
        this.opts.log?.(`listener for ${event} threw: ${(e as Error).message}`)
      }
    }
  }

  private setState(state: ClientState, error?: string, closeCode?: number) {
    this._state = state
    this._error = error
    this.emit('state', { state, error, closeCode })
  }

  // ------------------------------------------------------------ lifecycle

  /** Connect as an already-paired device and stay connected. */
  connect() {
    if (!this.opts.deviceId) throw new Error('This device is not paired yet')
    if (!this.stopped) return
    this.stopped = false
    this.attempt = 0
    this.open()
  }

  /**
   * Pair this device with a one-time code from `tdsrv pair`. Resolves with the
   * device record once the server registered the key; the connection then
   * stays up like connect().
   */
  pair(code: string, name: string): Promise<DeviceInfo> {
    if (!this.stopped) return Promise.reject(new Error('Already connected'))
    return new Promise<DeviceInfo>((resolve, reject) => {
      this.pairing = { code: normalizePairingCode(code), name, resolve, reject }
      this.stopped = false
      this.attempt = 0
      this.open()
    })
  }

  /** Disconnect and stop reconnecting. Pending calls fail with connection_lost. */
  close() {
    this.stopped = true
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
    this.reconnectTimer = null
    this.stopHeartbeat()
    const ws = this.ws
    this.ws = null
    if (ws) {
      ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null
      try {
        ws.close(1000, 'client closed')
      } catch {
        /* already closed */
      }
    }
    this.failPending()
    this.pairing?.reject(new Error('Pairing cancelled'))
    this.pairing = null
    this.setState('idle')
  }

  private open() {
    if (this.stopped) return
    this.setState(this.attempt === 0 ? 'connecting' : 'offline', this._error)
    let ws: WebSocketLike
    try {
      const url = wsUrl(this.opts.url, WS_PATH)
      ws = this.opts.createSocket ? this.opts.createSocket(url) : (new WebSocket(url) as unknown as WebSocketLike)
    } catch (e) {
      this.onDropped(0, (e as Error).message)
      return
    }
    ws.binaryType = 'arraybuffer'
    this.ws = ws
    this.lastRx = Date.now()
    ws.onopen = () => {
      this.lastRx = Date.now()
      this.setState('authenticating')
    }
    ws.onmessage = (ev) => {
      this.lastRx = Date.now()
      if (typeof ev.data === 'string') {
        let msg: ServerMsg
        try {
          msg = JSON.parse(ev.data)
        } catch {
          return
        }
        void this.onMessage(ws, msg)
      } else if (ev.data instanceof ArrayBuffer || ArrayBuffer.isView(ev.data)) {
        try {
          const f = decodeFrame(ev.data as ArrayBuffer)
          if (f?.kind === 'quotes') this.emit('quotes', f.batch)
        } catch (e) {
          this.opts.log?.(`bad binary frame: ${(e as Error).message}`)
        }
      }
    }
    ws.onerror = () => {
      /* onclose follows with the code */
    }
    ws.onclose = (ev) => {
      if (this.ws !== ws) return
      this.ws = null
      this.onDropped(ev.code, ev.reason)
    }
  }

  private onDropped(code: number, reason: string) {
    this.stopHeartbeat()
    this.failPending()
    if (this.pairing) {
      const p = this.pairing
      this.pairing = null
      this.stopped = true
      p.reject(new Error(reason || (code === CLOSE.authFailed ? 'Pairing was refused' : 'Could not reach the server')))
      this.setState('idle', reason || undefined, code)
      return
    }
    if (this.stopped) return
    if (FATAL_CLOSE_CODES.includes(code)) {
      this.stopped = true
      this.setState('failed', reason || 'The server refused this device', code)
      return
    }
    const base = code === CLOSE.rateLimited ? 30_000 : 500
    const delay = Math.min(30_000, base * 2 ** this.attempt) * (0.5 + Math.random())
    this.attempt++
    this.setState('offline', reason || 'Connection lost', code)
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      this.open()
    }, delay)
  }

  private failPending() {
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer)
      const order = (ORDER_ACTIONS as readonly string[]).includes(p.method)
      p.reject(
        new RpcError(
          ERR.connectionLost,
          order
            ? 'The connection to the server dropped before it answered, so the outcome of this order action is unknown. Check Orders before trying again.'
            : 'The connection to the server dropped before it answered.'
        )
      )
      this.pending.delete(id)
    }
  }

  private send(msg: ClientMsg) {
    if (this.ws?.readyState === OPEN) this.ws.send(JSON.stringify(msg))
  }

  private startHeartbeat() {
    this.stopHeartbeat()
    this.heartbeatTimer = setInterval(() => {
      if (Date.now() - this.lastRx > this.heartbeatMs * 2.5) {
        this.opts.log?.('server went quiet; reconnecting')
        const ws = this.ws
        if (ws) {
          this.ws = null
          ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null
          try {
            ws.close(CLOSE.timeout, 'heartbeat timeout')
          } catch {
            /* ignore */
          }
        }
        this.onDropped(CLOSE.timeout, 'Server stopped responding')
        return
      }
      this.send({ t: 'ping', ts: Date.now() })
    }, this.heartbeatMs)
  }

  private stopHeartbeat() {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer)
    this.heartbeatTimer = null
  }

  // ------------------------------------------------------------ messages

  private async onMessage(ws: WebSocketLike, msg: ServerMsg) {
    switch (msg.t) {
      case 'hello':
        return this.onHello(ws, msg)
      case 'ready': {
        this._device = msg.device
        this._features = Array.isArray(msg.features) ? msg.features : []
        this._status = msg.status
        this.heartbeatMs = Math.max(1000, msg.heartbeatMs || 15_000)
        this.attempt = 0
        this.startHeartbeat()
        this.setState('ready')
        if (msg.paired) {
          this.opts.deviceId = msg.device.id
          this.emit('paired', msg.device)
        }
        if (this.pairing) {
          this.pairing.resolve(msg.device)
          this.pairing = null
        }
        this.replaySubscriptions()
        this.emit('ready', msg)
        this.emit('status', msg.status)
        return
      }
      case 'res': {
        const p = this.pending.get(msg.id)
        if (!p) return
        this.pending.delete(msg.id)
        clearTimeout(p.timer)
        if (msg.ok) p.resolve(msg.result)
        else p.reject(new RpcError(msg.error?.code ?? ERR.internal, msg.error?.message ?? 'Request failed'))
        return
      }
      case 'evt': {
        if (msg.name === 'status') this._status = msg.data as ConnectionStatus
        if (msg.name === 'device') this._device = msg.data as DeviceInfo
        this.emit(msg.name, msg.data as never)
        return
      }
      case 'ping':
        return this.send({ t: 'pong', ts: msg.ts })
      case 'pong':
        return
      case 'error':
        this._error = msg.message
        this.opts.log?.(`server error ${msg.code}: ${msg.message}`)
        return
    }
  }

  private async onHello(ws: WebSocketLike, hello: HelloMsg) {
    this._server = hello.server
    this.session = null
    if (PROTOCOL_VERSION < hello.minProtocol || PROTOCOL_VERSION > hello.protocol) {
      ws.close(CLOSE.badRequest, 'protocol version mismatch')
      return
    }
    const tlsFingerprint = ws.tlsFingerprint?.()
    this.session = { nonce: hello.nonce, tlsFingerprint }
    const client = this.opts.client
    try {
      if (this.pairing) {
        const sig = await this.opts.signer.sign(
          challengePayload({ purpose: 'pair', serverId: hello.server.id, nonce: hello.nonce, subject: this.opts.signer.publicKey, tlsFingerprint })
        )
        if (this.ws !== ws) return
        this.send({
          t: 'pair',
          protocol: PROTOCOL_VERSION,
          code: this.pairing.code,
          publicKey: this.opts.signer.publicKey,
          name: this.pairing.name,
          signature: toBase64Url(sig),
          tlsFingerprint,
          client
        })
        return
      }
      const deviceId = this.opts.deviceId!
      const sig = await this.opts.signer.sign(
        challengePayload({ purpose: 'auth', serverId: hello.server.id, nonce: hello.nonce, subject: deviceId, tlsFingerprint })
      )
      if (this.ws !== ws) return
      this.send({ t: 'auth', protocol: PROTOCOL_VERSION, deviceId, signature: toBase64Url(sig), tlsFingerprint, client })
    } catch (e) {
      this.opts.log?.(`signing failed: ${(e as Error).message}`)
      ws.close(CLOSE.authFailed, 'could not sign the challenge')
    }
  }

  // ------------------------------------------------------------ RPC

  /** Call a server method. Fails at once when not connected; never retried. */
  call<M extends MethodName>(method: M, ...args: Params<M> extends void ? [] : [Params<M>]): Promise<Result<M>> {
    if (this._state !== 'ready' || this.ws?.readyState !== OPEN)
      return Promise.reject(new RpcError(ERR.notConnected, 'Not connected to the Tasty Desk server'))
    const id = this.nextId++
    const order = (ORDER_ACTIONS as readonly string[]).includes(method)
    const timeoutMs = (this.opts.timeoutMs ?? 30_000) * (order ? 2 : 1)
    return new Promise<Result<M>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(
          new RpcError(
            ERR.timeout,
            order
              ? 'The server did not answer in time, so the outcome of this order action is unknown. Check Orders before trying again.'
              : 'The server did not answer in time.'
          )
        )
      }, timeoutMs)
      this.pending.set(id, { method, resolve: resolve as (v: unknown) => void, reject, timer })
      this.send({ t: 'req', id, method, params: args[0] })
    })
  }

  /**
   * An order action (or an approval) confirmed with the device's trade key.
   * `confirm` signs the exact request; on iOS that shows the biometric prompt.
   * The signature is bound to this connection: if the connection drops before
   * the request is sent, the call fails and nothing was sent.
   */
  async confirmedCall<M extends MethodName>(method: M, params: Params<M>, confirm: TradeConfirmer, summary: string): Promise<Result<M>> {
    const session = this.session
    const server = this._server
    const deviceId = this.opts.deviceId
    if (this._state !== 'ready' || !session || !server || !deviceId)
      throw new RpcError(ERR.notConnected, 'Not connected to the Tasty Desk server')
    const requestNonce = randomBase64Url(18)
    const payload = tradeConfirmPayload({
      serverId: server.id,
      connectionNonce: session.nonce,
      deviceId,
      method,
      requestNonce,
      params: params as Record<string, unknown>,
      tlsFingerprint: session.tlsFingerprint
    })
    const sig = await confirm(payload, summary)
    if (this.session !== session) throw new RpcError(ERR.connectionLost, 'The connection changed while confirming. Nothing was sent; try again.')
    const withConfirm = { ...(params as Record<string, unknown>), confirm: { nonce: requestNonce, signature: toBase64Url(sig) } }
    return (this.call as (m: M, p: unknown) => Promise<Result<M>>)(method, withConfirm)
  }

  /** Fire-and-forget request (no response). */
  private notify(method: MethodName, params: unknown) {
    if (this._state === 'ready') this.send({ t: 'req', method, params })
  }

  // ------------------------------------------------------------ subscriptions

  subscribeQuotes(symbols: string[]) {
    const fresh: string[] = []
    for (const s of symbols) {
      if (!s) continue
      const c = this.quoteSubs.get(s) ?? 0
      this.quoteSubs.set(s, c + 1)
      if (c === 0) fresh.push(s)
    }
    if (fresh.length) this.notify('quotes.sub', { symbols: fresh })
  }

  unsubscribeQuotes(symbols: string[]) {
    const gone: string[] = []
    for (const s of symbols) {
      const c = this.quoteSubs.get(s) ?? 0
      if (c > 1) this.quoteSubs.set(s, c - 1)
      else if (c === 1) {
        this.quoteSubs.delete(s)
        gone.push(s)
      }
    }
    if (gone.length) this.notify('quotes.unsub', { symbols: gone })
  }

  subscribeCandles(symbol: string, period: string, fromTime: number, rth: boolean) {
    const key = `${symbol}|${period}|${rth}`
    const cur = this.candleSubs.get(key)
    if (cur) {
      cur.count++
      return
    }
    this.candleSubs.set(key, { symbol, period, fromTime, rth, count: 1 })
    this.notify('candles.sub', { symbol, period, fromTime, rth })
  }

  unsubscribeCandles(symbol: string, period: string, rth: boolean) {
    const key = `${symbol}|${period}|${rth}`
    const cur = this.candleSubs.get(key)
    if (!cur) return
    if (--cur.count > 0) return
    this.candleSubs.delete(key)
    this.notify('candles.unsub', { symbol, period, rth })
  }

  subscribeTimeSales(symbol: string) {
    const c = this.tsSubs.get(symbol) ?? 0
    this.tsSubs.set(symbol, c + 1)
    if (c === 0) this.notify('ts.sub', { symbol })
  }

  unsubscribeTimeSales(symbol: string) {
    const c = this.tsSubs.get(symbol) ?? 0
    if (c > 1) return void this.tsSubs.set(symbol, c - 1)
    if (c === 0) return
    this.tsSubs.delete(symbol)
    this.notify('ts.unsub', { symbol })
  }

  private replaySubscriptions() {
    if (this.quoteSubs.size) this.notify('quotes.sub', { symbols: [...this.quoteSubs.keys()] })
    for (const c of this.candleSubs.values()) this.notify('candles.sub', { symbol: c.symbol, period: c.period, fromTime: c.fromTime, rth: c.rth })
    for (const s of this.tsSubs.keys()) this.notify('ts.sub', { symbol: s })
  }
}

import { isTerminal } from '@tasty-desk/core/orderStatus'
import { candleKey } from '@tasty-desk/core/quoteCodec'
import { INTENT_OUTCOMES, type AgentApproval, type CandleUpdate, type ConnectionStatus, type DeviceInfo, type OrderIntent, type QuoteBatch } from '@tasty-desk/core/types'
import { decodeFrame } from './binary'
import { approvalContent, intentContent, tradeConfirmPayload, type ConfirmedContent, type TradeConfirmer } from './confirm'
import { challengePayload, randomBase64Url, toBase64Url, type DeviceSigner } from './crypto'
import { normalizePairingCode, wsUrl } from './pairing'
import {
  CLOSE,
  ERR,
  FATAL_CLOSE_CODES,
  MAX_SUBSCRIPTION_BATCH,
  ORDER_ACTIONS,
  PROTOCOL_VERSION,
  RpcError,
  WS_PATH,
  type ClientInfo,
  type CancelParams,
  type ClientMsg,
  type EventMap,
  type HelloMsg,
  type MethodName,
  type Params,
  type PreviewParams,
  type ProtocolFeature,
  type ReadyMsg,
  type Result,
  type ServerInfo,
  type ServerMsg,
  type SubmitParams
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
  /**
   * How long an order action keeps retrying (same intent id / request id)
   * after the connection dropped before the answer (default 60 s). The
   * server never dispatches twice, so this is safe.
   */
  orderRetryMs?: number
  log?: (msg: string) => void
}

const FINAL_OUTCOMES = new Set(['accepted', 'rejected', 'refused', 'expired', 'denied', 'settled'])

/** An accepted order can still fill, be cancelled or be rejected by the exchange. */
export function workingOrder(i: OrderIntent): boolean {
  if (i.outcome !== 'accepted' || i.operation === 'cancel') return false
  const b = i.broker
  return !isTerminal(b?.status) || !!b?.orders.some((o) => !isTerminal(o.status))
}

export interface OrderCallOptions {
  /**
   * Called before every retry after a dropped connection; throw to stop
   * (e.g. the user's authorization was revoked by locking the app). The
   * first attempt is the caller's own decision.
   */
  beforeRetry?: () => void
  /**
   * Called with a way to give up once an attempt surely came back unsent, and
   * with nothing when that ends: an attempt was lost and may have been acted
   * on, or the call is over. It stays while further attempts are under way.
   * Once given up nothing is tried again: the attempt under way is the last,
   * and if that one is lost the outcome is unknown (`connection_lost`).
   */
  onHeld?: (stop?: () => void) => void
}

/** Why a send the user gave up while it was held ended. */
export const STOPPED = 'Stopped. Nothing was sent.'
const STOPPED_LATE = 'Stopped, but the last try may have gone out before that: its answer was lost. It is never sent again. What became of it is being checked.'

type Events = EventMap & {
  state: { state: ClientState; error?: string; closeCode?: number }
  quotes: QuoteBatch
  /** Last local subscriber left. A cached price is no longer live. */
  quotesReleased: string[]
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
/** most symbols the server takes in one `market.metrics.sub` */
const METRICS_BATCH = 100
/**
 * How a silent connection is noticed: a ping goes out this often, and any
 * message counts as an answer. When this many in a row brought nothing, and
 * the first of them has had 12 s, the connection is dead: 12 to 15 s after the
 * last message. That leaves room for 3 s round trips, a server waiting 5 s for
 * its database, and 9 s of one long message (nothing else gets through then).
 */
const PING_MS = 3000
const PINGS_UNHEARD = 4
/**
 * Any message can be too long for that on a slow line, and it is asked for
 * again after each reconnect. So that this ends, a connection dropped for its
 * silence lets the next one be silent twice as long, up to this many pings
 * (192 to 195 s). Back to normal after CALM_PINGS answered in a row (30 s: by
 * then what was asked for on connecting has arrived or timed out).
 */
const MAX_PINGS_UNHEARD = 64
const CALM_PINGS = 10
/** Its answer can be some megabytes, like a chart's history: these two may take until they time out without a drop. */
const LONG_ANSWER = 'chain.get'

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
  private handshakeTimer: ReturnType<typeof setTimeout> | null = null
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null
  /** pings sent since the last message arrived */
  private unheard = 0
  /** requests with a lower id went out before the first of those pings */
  private silentFrom = 0
  /** pings that may go unheard before this connection counts as dead */
  private allowed = PINGS_UNHEARD
  /** chart histories asked for on this connection that have not arrived, by candle key */
  private histories = new Map<string, { id: number; until: number }>()
  private _state: ClientState = 'idle'
  private _error: string | undefined
  private _server: ServerInfo | null = null
  private _device: DeviceInfo | null = null
  private _status: ConnectionStatus | null = null
  private _features: string[] = []
  /** this connection's hello nonce and the TLS fingerprint we reported: trade confirmations bind to them */
  private session: { nonce: string; tlsFingerprint?: string } | null = null
  private pairing: { code: string; name: string; resolve(d: DeviceInfo): void; reject(e: Error): void } | null = null

  /** intents this client sent and has not seen settle; re-fetched after every reconnect */
  private inflight = new Map<string, string>()

  // desired subscriptions, replayed after every (re)connect
  private quoteSubs = new Map<string, number>()
  private candleSubs = new Map<string, { symbol: string; period: string; fromTime: number; rth: boolean; count: number }>()
  private tsSubs = new Map<string, number>()
  private metricsSubs = new Map<string, number>()
  private surfaceSubs = new Map<string, number>()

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
  /** additive features the server announced in `ready` (PROTOCOL_FEATURES) */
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
    this.stopConnectionTimers()
    this.closeSocket(1000, 'client closed')
    this.failPending()
    this.pairing?.reject(new Error('Pairing cancelled'))
    this.pairing = null
    this.setState('idle')
  }

  private closeSocket(code: number, reason: string) {
    const ws = this.ws
    this.ws = null
    if (ws) {
      ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null
      try {
        ws.close(code, reason)
      } catch {
        /* already closed */
      }
    }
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
    // Allow time for the connection and the server's 15 s sign-in window.
    // A silent socket may never deliver hello, ready or even a close event.
    this.handshakeTimer = setTimeout(() => {
      this.closeSocket(CLOSE.timeout, 'handshake timeout')
      this.onDropped(CLOSE.timeout, 'Timed out connecting to the server')
    }, 30_000)
    ws.onopen = () => {
      this.setState('authenticating')
    }
    ws.onmessage = (ev) => {
      this.unheard = 0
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
    this.stopConnectionTimers()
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
    // 0.2.1 used 4401 for this one timeout as well as actual refusals.
    if (this._state === 'authenticating' && code === CLOSE.authFailed && reason === 'Authentication timed out') code = CLOSE.timeout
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
    this.stopConnectionTimers()
    this.unheard = 0
    this.histories.clear()
    let calm = 0
    let last = Date.now()
    this.heartbeatTimer = setInterval(() => {
      // Late: the device slept or the app was suspended or busy. That was not the server's silence, so check afresh.
      if (Date.now() - last > PING_MS * 2) this.unheard = 0
      last = Date.now()
      calm = this.unheard > 1 ? 0 : calm + 1
      if (calm >= CALM_PINGS) this.allowed = PINGS_UNHEARD
      if (this.unheard >= this.allowed && !this.awaitsLongAnswer()) {
        this.allowed = Math.min(this.unheard * 2, MAX_PINGS_UNHEARD)
        this.opts.log?.('server went quiet; reconnecting')
        this.closeSocket(CLOSE.timeout, 'heartbeat timeout')
        this.onDropped(CLOSE.timeout, 'Server stopped responding')
        return
      }
      if (this.unheard++ === 0) this.silentFrom = this.nextId
      this.send({ t: 'ping', ts: Date.now() })
    }, PING_MS)
  }

  /**
   * An option chain or a chart's history may be what keeps the line busy (until it times out).
   * Only one asked for before the silence: the server answers a ping at once,
   * so on a working line that answer comes ahead of anything asked for later.
   */
  private awaitsLongAnswer() {
    for (const [id, p] of this.pending) if (id < this.silentFrom && p.method === LONG_ANSWER) return true
    for (const h of this.histories.values()) if (h.id < this.silentFrom && Date.now() < h.until) return true
    return false
  }

  private stopConnectionTimers() {
    if (this.handshakeTimer) clearTimeout(this.handshakeTimer)
    this.handshakeTimer = null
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
        this.refreshInflight()
        return
      }
      case 'res': {
        const p = this.pending.get(msg.id)
        if (!p) return
        this.pending.delete(msg.id)
        clearTimeout(p.timer)
        if (msg.ok) p.resolve(msg.result)
        else if (msg.error?.code === ERR.unknownMethod) {
          const message = p.method === 'orders.prepareCancel'
            ? 'Nothing was sent. Update the server to 0.2.1 to cancel from this app.'
            : 'Nothing was sent. Update the server to use this.'
          p.reject(new RpcError(ERR.unknownMethod, message))
        } else p.reject(new RpcError(msg.error?.code ?? ERR.internal, msg.error?.message ?? 'Request failed'))
        return
      }
      case 'evt': {
        if (msg.name === 'status') this._status = msg.data as ConnectionStatus
        if (msg.name === 'device') this._device = msg.data as DeviceInfo
        if (msg.name === 'intent') this.noteIntent(msg.data as OrderIntent)
        if (msg.name === 'candles' && (msg.data as CandleUpdate).snapshot) this.histories.delete((msg.data as CandleUpdate).key)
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
   * `confirm` signs the request and `content`, what it acts on (see
   * confirm.ts); on iOS that shows the biometric prompt. The signature is good
   * for this connection only, so there is one attempt and no retry:
   * `not_connected` means nothing was sent, `connection_lost` and `timeout`
   * mean the outcome is unknown until the server reports the intent.
   */
  async confirmedCall<M extends MethodName>(
    method: M,
    params: Params<M>,
    content: ConfirmedContent,
    confirm: TradeConfirmer,
    summary: string,
    /** called once the request is signed, right before it goes out */
    onSend?: () => void
  ): Promise<Result<M>> {
    const session = this.session
    const server = this._server
    const deviceId = this.opts.deviceId
    if (this._state !== 'ready' || !session || !server || !deviceId)
      throw new RpcError(ERR.notConnected, 'Not connected to the Tasty Desk server. Nothing was sent.')
    const requestNonce = randomBase64Url(18)
    const payload = tradeConfirmPayload({
      serverId: server.id,
      connectionNonce: session.nonce,
      deviceId,
      method,
      requestNonce,
      params: (params ?? {}) as Record<string, unknown>,
      content,
      tlsFingerprint: session.tlsFingerprint
    })
    const sig = await confirm(payload, summary)
    if (this.session !== session || this.state !== 'ready')
      throw new RpcError(ERR.notConnected, 'The connection changed while confirming. Nothing was sent; try again.')
    const withConfirm = { ...(params as Record<string, unknown>), confirm: { nonce: requestNonce, signature: toBase64Url(sig) } }
    onSend?.()
    return (this.call as (m: M, p: unknown) => Promise<Result<M>>)(method, withConfirm)
  }

  /** Fire-and-forget request (no response). */
  private notify(method: MethodName, params: unknown) {
    if (this._state === 'ready') this.send({ t: 'req', method, params })
  }

  // ------------------------------------------------------------ orders (protocol v2)

  /** Resolve when the client is ready again, or reject after `ms`. */
  private whenReady(ms: number): Promise<void> {
    if (this._state === 'ready') return Promise.resolve()
    // closed since the last attempt: no state is still to come
    if (this.stopped) return Promise.reject(new RpcError(ERR.connectionLost, 'The connection to the server is gone'))
    return new Promise((resolve, reject) => {
      const off = this.on('state', ({ state }) => {
        if (state === 'ready') {
          clearTimeout(timer)
          off()
          resolve()
        } else if (state === 'failed' || state === 'idle') {
          clearTimeout(timer)
          off()
          reject(new RpcError(ERR.connectionLost, 'The connection to the server is gone'))
        }
      })
      const timer = setTimeout(() => {
        off()
        reject(new RpcError(ERR.connectionLost, 'The server did not come back in time'))
      }, ms)
    })
  }

  /**
   * Send a reviewed intent. It is safe to repeat (the server keys it by intent
   * id): if the connection drops before the answer, wait for the reconnect and
   * ask again with the same id. The server answers with the stored outcome and
   * never sends the order twice.
   *
   * Once an attempt may have reached the server, every later failure (no
   * reconnect, `beforeRetry` stopping, a refused retry) is reported as
   * `connection_lost`: the outcome is unknown. Any other code means this
   * action was not sent.
   */
  private async submitCall(params: SubmitParams, opts: OrderCallOptions = {}): Promise<OrderIntent> {
    const deadline = Date.now() + (this.opts.orderRetryMs ?? 60_000)
    let maybeSent = false
    let held = false
    let gaveUp = false
    let stop = () => {}
    const stopping = new Promise<void>((resolve) => {
      stop = () => {
        gaveUp = true
        resolve()
      }
    })
    const hold = (now: boolean) => {
      if (now === held) return
      held = now
      opts.onHeld?.(now ? stop : undefined)
    }
    for (let attempt = 0; ; attempt++) {
      let calling = false
      try {
        if (attempt > 0) {
          await Promise.race([this.whenReady(Math.max(0, deadline - Date.now())), stopping])
          if (gaveUp) throw new RpcError(ERR.notConnected, STOPPED)
          // Still allowed to act (e.g. the app was not locked meanwhile)? Throws to stop.
          opts.beforeRetry?.()
        }
        calling = true
        const answer = await this.call('orders.submit', params)
        hold(false)
        return answer
      } catch (e) {
        const code = e instanceof RpcError ? e.code : ''
        const lost = code === ERR.connectionLost || code === ERR.timeout
        if (lost && calling) maybeSent = true
        const retryable = lost || code === ERR.notConnected
        const givenUp = gaveUp && retryable
        if (givenUp || !retryable || Date.now() >= deadline || this.stopped) {
          hold(false)
          if (givenUp) throw maybeSent ? new RpcError(ERR.connectionLost, STOPPED_LATE) : new RpcError(ERR.notConnected, STOPPED)
          if (maybeSent)
            throw new RpcError(
              ERR.connectionLost,
              `The server's answer was lost, so the outcome of this order action is unknown. It is never sent twice; check Orders before trying again.${retryable || code === ERR.unknownMethod ? '' : ` (${(e as Error).message})`}`
            )
          // The server's own `not_connected` says why nothing was sent: that is shown as it is.
          if (lost || (retryable && this.state !== 'ready')) throw new RpcError(ERR.notConnected, 'Not connected to the Tasty Desk server, so this order action was not sent.')
          throw e
        }
        hold(!maybeSent)
        this.opts.log?.(`orders.submit: ${code}; retrying with the same id`)
        if (code === ERR.notConnected) await new Promise((r) => setTimeout(r, 250))
      }
    }
  }

  private noteIntent(i: OrderIntent) {
    if (!this.inflight.has(i?.id)) return
    if (FINAL_OUTCOMES.has(i.outcome) && !workingOrder(i)) this.inflight.delete(i.id)
  }

  /** Read an order result by id and deliver it just like a live event. */
  async refreshIntent(intentId: string): Promise<void> {
    const i = await this.call('intents.get', { intentId })
    this.noteIntent(i)
    this.emit('intent', i)
  }

  /** After a reconnect, fetch every intent we sent that had not settled. */
  private refreshInflight() {
    for (const id of this.inflight.keys()) void this.refreshIntent(id).catch(() => {})
  }

  /** Intents this client submitted that have not settled yet (survives reconnects). */
  get pendingIntents(): string[] {
    return [...this.inflight.keys()]
  }

  /** Dry-run an order and store it on the server as a reviewed intent. */
  preview(params: PreviewParams): Promise<OrderIntent> {
    return this.call('orders.preview', params)
  }

  /** Send a reviewed intent. At most once, whatever happens to the connection. */
  async submitIntent(params: SubmitParams, opts?: OrderCallOptions): Promise<OrderIntent> {
    this.inflight.set(params.intentId, params.accountNumber)
    return this.answered(params.intentId, await this.submitCall(params, opts))
  }

  /**
   * submitIntent for a device with a trade key: the key signs exactly this
   * intent (account and order). One attempt; after a dropped connection the
   * intent's state is fetched on reconnect and emitted as an `intent` event.
   */
  async submitConfirmed(intent: OrderIntent, confirm: TradeConfirmer, summary: string): Promise<OrderIntent> {
    const params = { intentId: intent.id, accountNumber: intent.accountNumber }
    return this.answered(
      intent.id,
      await this.confirmedCall('orders.submit', params, intentContent(intent), confirm, summary, () => this.inflight.set(intent.id, intent.accountNumber))
    )
  }

  /** The answer to a send. One that does not say what became of this intent is a lost answer: it went out, and more is not known. */
  private answered(intentId: string, i: OrderIntent): OrderIntent {
    if (i?.id !== intentId || !INTENT_OUTCOMES.includes(i.outcome))
      throw new RpcError(ERR.connectionLost, "The server's answer did not say what became of this order action, so its outcome is unknown. It is never sent twice; check Orders before trying again.")
    this.noteIntent(i)
    return i
  }

  /** Approve an agent's order with the trade key: it signs what was shown and the exact order behind it. */
  approveConfirmed(a: AgentApproval, confirm: TradeConfirmer, summary: string): Promise<null> {
    return this.confirmedCall('approvals.respond', { id: a.id, approved: true }, approvalContent(a), confirm, summary)
  }

  /** Review a cancel of an order (or complex order); submitIntent or submitConfirmed sends it. */
  prepareCancel(params: CancelParams): Promise<OrderIntent> {
    return this.call('orders.prepareCancel', params)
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
    this.sendBatched('quotes.sub', fresh)
  }

  /** Symbol lists go out in batches the server accepts, each acknowledged. */
  private sendBatched(method: 'quotes.sub' | 'quotes.unsub', symbols: string[]) {
    if (this._state !== 'ready') return
    for (let i = 0; i < symbols.length; i += MAX_SUBSCRIPTION_BATCH) {
      const chunk = symbols.slice(i, i + MAX_SUBSCRIPTION_BATCH)
      this.call(method, { symbols: chunk }).catch((e: Error) => this.opts.log?.(`${method} of ${chunk.length} symbols failed: ${e.message}`))
    }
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
    if (gone.length) this.emit('quotesReleased', gone)
    this.sendBatched('quotes.unsub', gone)
  }

  subscribeCandles(symbol: string, period: string, fromTime: number, rth: boolean) {
    const key = `${symbol}|${period}|${rth}`
    const cur = this.candleSubs.get(key)
    if (cur) {
      cur.count++
      this.extendCandles(symbol, period, fromTime, rth)
      return
    }
    this.candleSubs.set(key, { symbol, period, fromTime, rth, count: 1 })
    this.askCandles({ symbol, period, fromTime, rth })
  }

  /**
   * An existing candle subscription needs history from an earlier start:
   * tell the server (it backfills and sends a new snapshot) and remember it
   * for replays. No-op unless it is earlier by more than a minute (M5).
   */
  extendCandles(symbol: string, period: string, fromTime: number, rth: boolean) {
    const cur = this.candleSubs.get(`${symbol}|${period}|${rth}`)
    if (!cur || !(fromTime < cur.fromTime - 60_000)) return
    cur.fromTime = fromTime
    this.askCandles({ symbol, period, fromTime, rth, extend: true })
  }

  /** The history arrives as a `candles` event, not as the answer to a call. */
  private askCandles(p: Params<'candles.sub'>) {
    if (this._state !== 'ready') return
    this.histories.set(candleKey(p.symbol, p.period, p.rth), { id: this.nextId++, until: Date.now() + (this.opts.timeoutMs ?? 30_000) })
    this.notify('candles.sub', p)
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

  /** The server supports an additive feature (protocol 2.1+, see PROTOCOL_FEATURES). */
  hasFeature(f: ProtocolFeature | string) {
    return this._features.includes(f)
  }

  /**
   * Market metrics for these symbols, pushed as `metrics` events when they
   * change (reference-counted, replayed after a reconnect). The first values
   * arrive as `metrics` events too.
   */
  subscribeMetrics(symbols: string[]) {
    const fresh: string[] = []
    for (const s of symbols) {
      if (!s) continue
      const c = this.metricsSubs.get(s) ?? 0
      this.metricsSubs.set(s, c + 1)
      if (c === 0) fresh.push(s)
    }
    if (fresh.length) this.subMetrics(fresh)
  }

  private subMetrics(symbols: string[]) {
    if (this._state !== 'ready' || !this.hasFeature('market.metrics')) return
    for (let i = 0; i < symbols.length; i += METRICS_BATCH)
      this.call('market.metrics.sub', { symbols: symbols.slice(i, i + METRICS_BATCH) }).then(
        (list) => {
          for (const m of list) if (this.metricsSubs.has(m.symbol)) this.emit('metrics', m)
        },
        (e: Error) => this.opts.log?.(`market.metrics.sub failed: ${e.message}`)
      )
  }

  unsubscribeMetrics(symbols: string[]) {
    const gone: string[] = []
    for (const s of symbols) {
      const c = this.metricsSubs.get(s) ?? 0
      if (c > 1) this.metricsSubs.set(s, c - 1)
      else if (c === 1) {
        this.metricsSubs.delete(s)
        gone.push(s)
      }
    }
    if (gone.length && this.hasFeature('market.metrics')) this.notify('market.metrics.unsub', { symbols: gone })
  }

  /**
   * Watch the volatility surface of an underlying: `surface` events while
   * subscribed (reference-counted, replayed after a reconnect; the current
   * state arrives as a `surface` event too).
   */
  subscribeSurface(symbol: string) {
    const c = this.surfaceSubs.get(symbol) ?? 0
    this.surfaceSubs.set(symbol, c + 1)
    if (c === 0) this.subSurface(symbol)
  }

  private subSurface(symbol: string) {
    if (this._state !== 'ready') return
    const fail = (error: string) => {
      this.opts.log?.(`analytics.surface.subscribe ${symbol} failed: ${error}`)
      if (this.surfaceSubs.has(symbol))
        this.emit('surface', { symbol, state: 'error', error, seq: 0, asOf: Date.now(), subscribed: 0, gridDeltas: [], grid: [], gridFlags: [], expiries: [] })
    }
    if (!this.hasFeature('analytics.surface')) return void queueMicrotask(() => fail('This server is too old for volatility surfaces. Update tdsrv.'))
    this.call('analytics.surface.subscribe', { symbol }).then(
      (s) => this.surfaceSubs.has(symbol) && this.emit('surface', s),
      (e: Error) => fail(e.message)
    )
  }

  unsubscribeSurface(symbol: string) {
    const c = this.surfaceSubs.get(symbol) ?? 0
    if (c > 1) return void this.surfaceSubs.set(symbol, c - 1)
    if (c === 0) return
    this.surfaceSubs.delete(symbol)
    if (this.hasFeature('analytics.surface')) this.notify('analytics.surface.unsubscribe', { symbol })
  }

  private replaySubscriptions() {
    // Set-based, batched and acknowledged (a 6,000-symbol replay is 6 requests).
    this.sendBatched('quotes.sub', [...this.quoteSubs.keys()])
    for (const c of this.candleSubs.values()) this.askCandles({ symbol: c.symbol, period: c.period, fromTime: c.fromTime, rth: c.rth })
    for (const s of this.tsSubs.keys()) this.notify('ts.sub', { symbol: s })
    this.subMetrics([...this.metricsSubs.keys()])
    for (const s of this.surfaceSubs.keys()) this.subSurface(s)
  }
}

import type { ConnState } from '../types'
import { messageText, type Timer } from './socket'

export interface AccountMessage {
  type: string
  data: any
  timestamp?: number
}

export interface AccountStreamerOptions {
  /** how long to wait for the `connect` ack before giving up on the socket */
  ackTimeoutMs?: number
  heartbeatMs?: number
  /** how long a heartbeat may go unanswered */
  heartbeatAckMs?: number
  createSocket?: (url: string) => WebSocket
}

/**
 * tastytrade account streamer: order / position / balance push notifications.
 *
 * - Every outbound message carries `auth-token: Bearer <access token>`;
 *   heartbeats fetch a fresh token each time so the 15-minute expiry never bites.
 * - The socket only counts as connected once the server acknowledged the
 *   `connect` for exactly the account set we asked for (matched by
 *   `request-id`) within `ackTimeoutMs`; otherwise it is closed and retried.
 * - Heartbeats must be answered within `heartbeatAckMs`, so a socket that is
 *   open but dead is detected.
 * - `onSynced` fires after EVERY acknowledged (re)connection, including the
 *   first, so the caller resyncs over REST whatever happened while we were away.
 */
export class AccountStreamer {
  private ws: WebSocket | null = null
  private stopped = true
  private attempt = 0
  private reqId = 0
  private heartbeatTimer: Timer | null = null
  private reconnectTimer: Timer | null = null
  private ackTimer: Timer | null = null
  private accounts: string[] = []
  private lastRx = 0
  /** the connect we are waiting on */
  private pendingConnect: { id: number; accounts: string } | null = null
  private heartbeatSentAt = 0
  private heartbeatAcked = true
  private ackedAccounts: string | null = null
  private readonly ackTimeoutMs: number
  private readonly heartbeatMs: number
  private readonly heartbeatAckMs: number

  constructor(
    private readonly url: string,
    private readonly accessToken: () => Promise<string>,
    private readonly onMessage: (m: AccountMessage) => void,
    private readonly onState: (s: ConnState, error?: string) => void,
    /** after every acknowledged (re)connection: resync over REST */
    private readonly onSynced: (accounts: string[]) => void,
    private readonly opts: AccountStreamerOptions = {}
  ) {
    this.ackTimeoutMs = opts.ackTimeoutMs ?? 10_000
    this.heartbeatMs = opts.heartbeatMs ?? 20_000
    this.heartbeatAckMs = opts.heartbeatAckMs ?? 15_000
  }

  /** Accounts the server acknowledged on the current socket, if any. */
  get subscribed(): string[] {
    return this.ackedAccounts ? this.ackedAccounts.split(',') : []
  }

  start(accounts: string[]) {
    this.accounts = [...new Set(accounts)].sort()
    if (!this.stopped) return void this.sendConnect()
    this.stopped = false
    void this.connect()
  }

  stop() {
    this.stopped = true
    this.clearTimers()
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
    this.reconnectTimer = null
    const ws = this.ws
    this.ws = null
    if (ws) {
      ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null
      ws.close()
    }
    this.onState('disconnected')
  }

  private clearTimers() {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer)
    if (this.ackTimer) clearTimeout(this.ackTimer)
    this.heartbeatTimer = this.ackTimer = null
  }

  private async send(action: string, value?: unknown): Promise<number | undefined> {
    const token = await this.accessToken()
    if (this.ws?.readyState !== WebSocket.OPEN) return undefined
    const id = ++this.reqId
    const msg: Record<string, unknown> = { action, 'auth-token': `Bearer ${token}`, 'request-id': id }
    if (value !== undefined) msg.value = value
    this.ws.send(JSON.stringify(msg))
    return id
  }

  private async sendConnect() {
    const ws = this.ws
    const accounts = this.accounts.join(',')
    try {
      const id = await this.send('connect', this.accounts)
      if (id === undefined || this.ws !== ws) return
      this.pendingConnect = { id, accounts }
      if (this.ackTimer) clearTimeout(this.ackTimer)
      this.ackTimer = setTimeout(() => {
        if (this.ws !== ws || !this.pendingConnect || this.pendingConnect.id !== id) return
        this.onState('error', 'account streamer did not acknowledge the subscription')
        ws?.close()
      }, this.ackTimeoutMs)
    } catch (e) {
      this.onState('error', (e as Error).message)
      ws?.close()
    }
  }

  private async connect() {
    if (this.stopped) return
    this.onState('connecting')
    this.ackedAccounts = null
    const ws = this.opts.createSocket ? this.opts.createSocket(this.url) : new WebSocket(this.url)
    this.ws = ws
    const handshake = setTimeout(() => {
      if (ws.readyState !== WebSocket.OPEN) ws.close()
    }, 15_000)
    ws.onopen = () => {
      clearTimeout(handshake)
      this.lastRx = Date.now()
      void this.sendConnect()
    }
    ws.onmessage = (ev) => {
      this.lastRx = Date.now()
      let msg: any
      try {
        msg = JSON.parse(messageText(ev.data))
      } catch {
        return
      }
      if (msg.action === 'connect') return this.onConnectAck(ws, msg)
      if (msg.action === 'heartbeat') {
        this.heartbeatAcked = true
        return
      }
      if (msg.type && msg.data) this.onMessage(msg as AccountMessage)
    }
    ws.onerror = () => this.onState('error', 'account streamer connection error')
    ws.onclose = () => {
      clearTimeout(handshake)
      this.clearTimers()
      this.pendingConnect = null
      this.ackedAccounts = null
      if (this.ws === ws) this.ws = null
      if (this.stopped) return
      this.onState('connecting')
      const delay = Math.min(30_000, 500 * 2 ** this.attempt++) * (0.5 + Math.random())
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = null
        void this.connect()
      }, delay)
    }
  }

  /**
   * The ack contract (M6): `action: connect`, our `request-id`, `status: ok`
   * and `value` = exactly the account set we asked for. An ack missing the
   * request id or the account list cannot be correlated: the socket is
   * treated as broken (closed and retried), never as subscribed.
   */
  private onConnectAck(ws: WebSocket, msg: any) {
    const p = this.pendingConnect
    if (!p) return
    const raw = msg['request-id']
    const rid = raw === undefined || raw === null || raw === '' ? Number.NaN : Number(raw)
    const fail = (why: string) => {
      this.onState('error', why)
      ws.close()
    }
    if (!Number.isFinite(rid)) return fail('account streamer acknowledged a subscription without its request id')
    // An ack for an earlier connect on this socket: not the one we wait for.
    if (rid !== p.id) return
    if (msg.status !== 'ok') return fail(msg.message ?? 'connect rejected')
    if (!Array.isArray(msg.value)) return fail('account streamer acknowledged a subscription without the account list')
    const echoed = [...new Set(msg.value.map(String))].sort().join(',')
    if (echoed !== p.accounts) return fail('account streamer acknowledged a different account set')
    this.pendingConnect = null
    if (this.ackTimer) clearTimeout(this.ackTimer)
    this.ackTimer = null
    this.ackedAccounts = p.accounts
    this.attempt = 0
    this.onState('connected')
    this.startHeartbeat(ws)
    this.onSynced(p.accounts ? p.accounts.split(',') : [])
  }

  private startHeartbeat(ws: WebSocket) {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer)
    this.heartbeatAcked = true
    this.heartbeatSentAt = Date.now()
    this.heartbeatTimer = setInterval(() => {
      const now = Date.now()
      if (!this.heartbeatAcked && now - this.heartbeatSentAt > this.heartbeatAckMs) {
        this.onState('error', 'account streamer stopped answering heartbeats')
        ws.close()
        return
      }
      if (now - this.lastRx > this.heartbeatMs * 3) {
        ws.close()
        return
      }
      if (this.heartbeatAcked && now - this.heartbeatSentAt >= this.heartbeatMs) {
        this.heartbeatAcked = false
        this.heartbeatSentAt = now
        void this.send('heartbeat').catch(() => {})
      }
    }, Math.min(this.heartbeatMs, Math.max(50, Math.floor(this.heartbeatAckMs / 2))))
  }
}

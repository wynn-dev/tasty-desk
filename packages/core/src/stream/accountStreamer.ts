import { blankSecrets } from '../blank'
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
  /** why the stream is down, once per reason until it is back, and when it is back */
  log?: (line: string) => void
}

/** What tastytrade worded itself, short and without anything that can be an account number or a token. */
function worded(text: unknown): string {
  if (typeof text !== 'string') return ''
  return blankSecrets(text)
    .replace(/[\w.+/=-]{6,}/g, (word) => (/\d/.test(word) ? '[hidden]' : word))
    .slice(0, 200)
}

const noToken = (why: string) => `No tastytrade token for the account stream (${worded(why)})`

/** The fields of a message and their types, never a value. */
function shapeOf(msg: unknown): string {
  const type = (v: unknown) => (v === null ? 'null' : Array.isArray(v) ? `list of ${v.length} (${[...new Set(v.map((x) => typeof x))].join(', ')})` : typeof v)
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return type(msg)
  return Object.entries(msg)
    .map(([k, v]) => `${worded(k)}: ${type(v)}`)
    .join(', ')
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
 *   open but dead is detected. An error for an answer, or for the accounts after
 *   they were acknowledged, ends the connection too.
 * - Retries wait longer each time until a heartbeat is answered: a server that
 *   confirms the accounts and then fails is not asked again at once. After a
 *   confirmed connection the wait is at most 5 seconds, because nothing can be
 *   sent or cancelled meanwhile.
 * - Whatever ends a connection is kept as the reason while the stream
 *   reconnects, and dropped once the server acknowledges the accounts again.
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
  /** the heartbeat we wait on went out; until then it waits for a token */
  private heartbeatSent = false
  private heartbeatAcked = true
  private ackedAccounts: string | null = null
  /** the request id of the connect that was acknowledged last */
  private ackedId = 0
  /** why the stream is down: the last failure since it was last acknowledged */
  private failure?: string
  /** the reasons logged since the accounts were last acknowledged */
  private logged = new Set<string>()
  private saidConnected = false
  /** the current socket is being closed for a reason already given */
  private failing = false
  /** the fields of the last message on this socket that was not the confirmation we wait for */
  private unread = ''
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
    this.failure = undefined
    this.logged.clear()
    this.saidConnected = false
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

  /** This connection is over: say why, and close it. `onclose` then retries. */
  private fail(ws: WebSocket | null, why: string, detail = '') {
    if (!ws || this.ws !== ws || this.failing) return
    this.pendingConnect = null
    this.failing = true
    this.setFailure(why, detail)
    ws.close()
  }

  private setFailure(why: string, detail = '') {
    this.failure = why
    if (!this.logged.has(why)) {
      this.logged.add(why)
      this.saidConnected = false
      this.opts.log?.(`Account stream: ${why}.${detail ? ` ${detail}.` : ''} Trying again.`)
    }
    this.onState('error', why)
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
        if (this.pendingConnect?.id !== id) return
        this.fail(ws, 'tastytrade did not confirm the accounts in time', this.unread ? `Fields of the last other message: ${this.unread}` : 'Nothing was received')
      }, this.ackTimeoutMs)
    } catch (e) {
      this.fail(ws, noToken((e as Error).message))
    }
  }

  private async connect() {
    if (this.stopped) return
    this.onState('connecting', this.failure)
    this.ackedAccounts = null
    this.unread = ''
    this.failing = false
    const ws = this.opts.createSocket ? this.opts.createSocket(this.url) : new WebSocket(this.url)
    ws.binaryType = 'arraybuffer'
    this.ws = ws
    let opened = false
    let socketError = ''
    const handshake = setTimeout(() => {
      if (ws.readyState !== WebSocket.OPEN) this.fail(ws, 'Could not connect to the account stream (no answer in 15 seconds)')
    }, 15_000)
    ws.onopen = () => {
      clearTimeout(handshake)
      opened = true
      this.lastRx = Date.now()
      void this.sendConnect()
    }
    ws.onmessage = (ev) => {
      this.lastRx = Date.now()
      let msg: any
      try {
        msg = JSON.parse(messageText(ev.data))
      } catch {
        this.unread = 'not JSON'
        return
      }
      // tastytrade's own SDK also takes several messages in one: { results: [...] }.
      for (const m of Array.isArray(msg?.results) ? msg.results : [msg]) this.onOne(ws, m)
    }
    // Not usable from here on. The close that always follows usually has a better reason.
    ws.onerror = (ev) => {
      socketError = (ev as ErrorEvent)?.message ?? ''
      if (!this.failing) this.onState('error', this.failure ?? 'The connection to the account stream failed')
    }
    ws.onclose = (ev) => {
      clearTimeout(handshake)
      this.clearTimers()
      const acked = this.ackedAccounts !== null
      this.pendingConnect = null
      this.ackedAccounts = null
      if (this.ws === ws) this.ws = null
      if (this.stopped) return
      if (!this.failing) {
        const said = [ev?.code && `code ${ev.code}`, worded(ev?.reason || socketError)].filter(Boolean).join(': ')
        const what = !opened ? 'Could not connect to the account stream' : acked ? 'The connection to the account stream was lost' : 'The account stream closed before tastytrade confirmed the accounts'
        this.setFailure(said ? `${what} (${said})` : what)
      }
      this.onState('connecting', this.failure)
      if (acked) this.attempt = Math.min(this.attempt, 3)
      const backoff = Math.min(30_000, 500 * 2 ** this.attempt++) * (0.5 + Math.random())
      const delay = acked ? Math.min(5000, backoff) : backoff
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = null
        void this.connect()
      }, delay)
    }
  }

  private onOne(ws: WebSocket, msg: any) {
    if (msg?.action === 'connect') return this.onConnectAck(ws, msg)
    if (this.pendingConnect || this.ackedAccounts === null) this.unread = shapeOf(msg)
    if (msg?.action === 'heartbeat') {
      if (this.failing || this.ackedAccounts === null) return
      // Not every answer has to carry a status; only an error is one.
      if (msg.status === 'error') return this.fail(ws, `tastytrade reported an error on the account stream (${worded(msg.message) || 'no reason given'})`, `Answer to a heartbeat. Fields received: ${shapeOf(msg)}`)
      this.heartbeatAcked = true
      this.attempt = 0
      return
    }
    if (msg?.type && msg.data) this.onMessage(msg as AccountMessage)
  }

  /**
   * The ack contract (M6): `action: connect`, `status: ok` and our
   * `request-id` (a number, or the same number as text). Each connect has its
   * own id and names its accounts, so the id says which accounts are
   * confirmed. tastytrade documents `value` = those accounts, but leaves it
   * out in practice; when it is there, it must be exactly the set we asked for.
   * An ack that fails this is never counted as subscribed: the socket is closed
   * and retried. A refusal needs no request id: tastytrade also sends it without.
   * One that comes after the ack ends the connection as well, unless it names
   * another connect than the acknowledged one.
   * https://developer.tastytrade.com/docs/guides/stream-account-updates
   * https://github.com/tastytrade/tastytrade-api-js/pull/71
   */
  private onConnectAck(ws: WebSocket, msg: any) {
    const p = this.pendingConnect
    const raw = msg['request-id']
    const rid = raw === undefined || raw === null || raw === '' ? Number.NaN : Number(raw)
    if (!p) {
      if (msg.status !== 'error' || this.ackedAccounts === null || (Number.isFinite(rid) && rid !== this.ackedId)) return
      return this.fail(ws, `tastytrade refused the account stream after confirming it (${worded(msg.message) || 'no reason given'})`, `Fields received: ${shapeOf(msg)}`)
    }
    const fail = (why: string) => this.fail(ws, why, `Accounts asked for: ${p.accounts.split(',').length}. Fields received: ${shapeOf(msg)}`)
    // An ack for an earlier connect on this socket: not the one we wait for.
    if (Number.isFinite(rid) && rid !== p.id) return void (this.unread = `${shapeOf(msg)} (for another request id)`)
    if (msg.status !== 'ok') return fail(`tastytrade refused the account stream (${worded(msg.message) || 'no reason given'})`)
    if (!Number.isFinite(rid)) return fail('tastytrade confirmed an account stream without its request id')
    if (msg.value !== undefined) {
      const echoed = [...new Set([msg.value].flat().map(String))].sort().join(',')
      if (echoed !== p.accounts) return fail('tastytrade confirmed a different set of accounts than asked for')
    }
    this.pendingConnect = null
    if (this.ackTimer) clearTimeout(this.ackTimer)
    this.ackTimer = null
    this.ackedAccounts = p.accounts
    this.ackedId = p.id
    this.failure = undefined
    this.logged.clear()
    if (!this.saidConnected) this.opts.log?.('Account stream: connected.')
    this.saidConnected = true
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
        this.fail(ws, this.heartbeatSent ? 'tastytrade stopped answering on the account stream' : noToken('no answer in time'))
        return
      }
      if (now - this.lastRx > this.heartbeatMs * 3) {
        this.fail(ws, 'The account stream went silent')
        return
      }
      if (this.heartbeatAcked && now - this.heartbeatSentAt >= this.heartbeatMs) {
        this.heartbeatAcked = false
        this.heartbeatSentAt = now
        this.heartbeatSent = false
        this.send('heartbeat').then(
          (id) => {
            if (id === undefined || this.ws !== ws) return
            this.heartbeatSent = true
            this.heartbeatSentAt = Date.now()
          },
          (e) => this.fail(ws, noToken((e as Error).message))
        )
      }
    }, Math.min(this.heartbeatMs, Math.max(50, Math.floor(this.heartbeatAckMs / 2))))
  }
}

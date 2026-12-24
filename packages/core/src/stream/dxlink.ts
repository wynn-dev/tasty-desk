import { blankSecrets } from '../blank'
import { EVENT_FIELDS, FieldIndex, walkCompact, walkFull, type RowHandler } from './compact'
import type { ConnState } from '../types'
import { messageText, type Timer } from './socket'

export interface DxSub {
  type: string
  symbol: string
  fromTime?: number
}

export interface QuoteTokenInfo {
  token: string
  url: string
  level: string
}

const FEED_CHANNEL = 1
const KEEPALIVE_MS = 30_000
const SILENCE_TIMEOUT_MS = 65_000
const TOKEN_MAX_AGE_MS = 20 * 3600_000
const MAX_SUB_BATCH = 2000
const HANDSHAKE_TIMEOUT_MS = 15_000

export const subKey = (s: DxSub) => `${s.type}\u0001${s.symbol}`

/**
 * Single shared DXLink connection. tastytrade allows only 5 concurrent sessions
 * per user, so every client's data comes through this one socket. Uses the
 * standard WebSocket API only (Node 22+, Bun, browsers, iOS JS runtimes).
 */
export class DxLinkClient {
  private ws: WebSocket | null = null
  private state: ConnState = 'disconnected'
  private stopped = true
  private attempt = 0
  private reconnectTimer: Timer | null = null
  private keepaliveTimer: Timer | null = null
  private lastRx = 0
  private token: (QuoteTokenInfo & { fetchedAt: number }) | null = null
  private authSent = false
  private channelOpen = false
  private readonly index = new FieldIndex(EVENT_FIELDS)
  /** desired subscriptions; replayed on every reconnect */
  private readonly subs = new Map<string, DxSub>()
  private pendingAdd = new Map<string, DxSub>()
  private pendingRemove = new Map<string, DxSub>()
  private flushScheduled = false
  /** bumps on every connection attempt and every stop: older attempts give up (M4) */
  private attemptGen = 0
  msgCount = 0

  constructor(
    private readonly getToken: () => Promise<QuoteTokenInfo>,
    private readonly onRow: RowHandler,
    private readonly onState: (s: ConnState, info?: { level?: string; error?: string }) => void,
    private readonly onEventsSeen?: (n: number) => void
  ) {}

  get connState() {
    return this.state
  }

  get subscriptionCount() {
    return this.subs.size
  }

  start() {
    if (!this.stopped) return
    this.stopped = false
    void this.connect()
  }

  stop() {
    this.stopped = true
    this.attemptGen++
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
    if (this.keepaliveTimer) clearInterval(this.keepaliveTimer)
    this.reconnectTimer = this.keepaliveTimer = null
    const ws = this.ws
    this.ws = null
    if (ws) {
      ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null
      ws.close()
    }
    this.setState('disconnected')
  }

  /** Forget the cached quote token (new credentials or a new brokerage session). */
  invalidateToken() {
    this.token = null
  }

  add(subs: DxSub[]) {
    for (const s of subs) {
      const k = subKey(s)
      this.subs.set(k, s)
      this.pendingRemove.delete(k)
      this.pendingAdd.set(k, s)
    }
    this.scheduleFlush()
  }

  remove(subs: DxSub[]) {
    for (const s of subs) {
      const k = subKey(s)
      if (!this.subs.delete(k)) continue
      if (this.pendingAdd.delete(k)) continue // never sent
      this.pendingRemove.set(k, { type: s.type, symbol: s.symbol })
    }
    this.scheduleFlush()
  }

  private setState(s: ConnState, info?: { level?: string; error?: string }) {
    this.state = s
    this.onState(s, info)
  }

  private send(msg: unknown) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg))
  }

  private scheduleFlush() {
    if (this.flushScheduled) return
    this.flushScheduled = true
    // Coalesce bursts (e.g. opening a 200-strike chain) into one frame.
    setTimeout(() => {
      this.flushScheduled = false
      this.flushSubs()
    }, 25)
  }

  private flushSubs() {
    if (!this.channelOpen) return
    const add = [...this.pendingAdd.values()]
    const remove = [...this.pendingRemove.values()]
    this.pendingAdd.clear()
    this.pendingRemove.clear()
    for (let i = 0; i < remove.length; i += MAX_SUB_BATCH)
      this.send({ type: 'FEED_SUBSCRIPTION', channel: FEED_CHANNEL, remove: remove.slice(i, i + MAX_SUB_BATCH) })
    for (let i = 0; i < add.length; i += MAX_SUB_BATCH)
      this.send({ type: 'FEED_SUBSCRIPTION', channel: FEED_CHANNEL, add: add.slice(i, i + MAX_SUB_BATCH) })
  }

  /** A token for attempt `gen`; installed only if that attempt is still the current one. */
  private async ensureToken(force: boolean, gen: number) {
    if (!force && this.token && Date.now() - this.token.fetchedAt < TOKEN_MAX_AGE_MS) return this.token
    const t = await this.getToken()
    const token = { ...t, fetchedAt: Date.now() }
    if (gen === this.attemptGen) this.token = token
    return token
  }

  private async connect(forceToken = false) {
    if (this.stopped) return
    const gen = ++this.attemptGen
    this.setState('connecting')
    let token: QuoteTokenInfo
    try {
      token = await this.ensureToken(forceToken, gen)
    } catch (e) {
      if (gen !== this.attemptGen || this.stopped) return
      this.setState('error', { error: `Quote token: ${(e as Error).message}` })
      this.scheduleReconnect()
      return
    }
    // A restart (or a newer attempt) happened while we waited: this one is dead.
    if (this.stopped || gen !== this.attemptGen) return
    this.authSent = false
    this.channelOpen = false
    const ws = new WebSocket(token.url)
    this.ws = ws
    const handshake = setTimeout(() => {
      if (ws.readyState !== WebSocket.OPEN) ws.close()
    }, HANDSHAKE_TIMEOUT_MS)
    ws.onopen = () => {
      clearTimeout(handshake)
      if (this.ws !== ws) return ws.close()
      this.lastRx = Date.now()
      this.send({ type: 'SETUP', channel: 0, version: '0.1-DXF-JS/0.3.0', keepaliveTimeout: 60, acceptKeepaliveTimeout: 60 })
      this.keepaliveTimer = setInterval(() => {
        this.send({ type: 'KEEPALIVE', channel: 0 })
        if (Date.now() - this.lastRx > SILENCE_TIMEOUT_MS) ws.close()
      }, KEEPALIVE_MS)
    }
    ws.onmessage = (ev) => {
      if (this.ws !== ws) return
      this.lastRx = Date.now()
      let msg: any
      try {
        msg = JSON.parse(messageText(ev.data))
      } catch {
        return
      }
      this.handle(msg, token)
    }
    ws.onerror = () => {
      if (this.ws === ws) this.setState('error', { error: 'DXLink connection error' })
    }
    ws.onclose = () => {
      clearTimeout(handshake)
      // A socket from an older attempt: nothing of ours to tear down or retry.
      if (this.ws !== ws) return
      if (this.keepaliveTimer) clearInterval(this.keepaliveTimer)
      this.keepaliveTimer = null
      this.ws = null
      this.channelOpen = false
      if (!this.stopped) {
        if (this.state !== 'error') this.setState('connecting')
        this.scheduleReconnect()
      }
    }
  }

  private handle(msg: any, token: QuoteTokenInfo) {
    switch (msg.type) {
      case 'FEED_DATA': {
        this.msgCount++
        const n = Array.isArray(msg.data) && typeof msg.data[0] === 'string'
          ? walkCompact(msg.data, this.index, this.onRow)
          : walkFull(msg.data, this.onRow)
        this.onEventsSeen?.(n)
        return
      }
      case 'AUTH_STATE':
        if (msg.state === 'UNAUTHORIZED') {
          if (this.authSent) {
            // Token rejected: mint a new one on the next connect.
            this.token = null
            this.ws?.close()
            return
          }
          this.authSent = true
          this.send({ type: 'AUTH', channel: 0, token: token.token })
        } else if (msg.state === 'AUTHORIZED') {
          this.send({ type: 'CHANNEL_REQUEST', channel: FEED_CHANNEL, service: 'FEED', parameters: { contract: 'AUTO' } })
        }
        return
      case 'CHANNEL_OPENED':
        if (msg.channel !== FEED_CHANNEL) return
        this.send({
          type: 'FEED_SETUP',
          channel: FEED_CHANNEL,
          acceptAggregationPeriod: 0.1,
          acceptDataFormat: 'COMPACT',
          acceptEventFields: EVENT_FIELDS
        })
        this.channelOpen = true
        this.attempt = 0
        this.setState('connected', { level: token.level })
        // Replay everything we want, in one reset.
        this.pendingAdd = new Map(this.subs)
        this.pendingRemove.clear()
        if (this.subs.size) this.send({ type: 'FEED_SUBSCRIPTION', channel: FEED_CHANNEL, reset: true, add: [] })
        this.flushSubs()
        return
      case 'FEED_CONFIG':
        if (msg.eventFields) this.index.set(msg.eventFields)
        return
      case 'ERROR':
        console.warn('[dxlink] error', blankSecrets(`${msg.error} ${msg.message}`))
        this.setState('error', { error: `${msg.error ?? ''} ${msg.message ?? ''}`.trim() })
        return
      case 'CHANNEL_CLOSED':
        if (msg.channel === FEED_CHANNEL) this.ws?.close()
        return
      default:
        return
    }
  }

  private scheduleReconnect() {
    if (this.stopped || this.reconnectTimer) return
    const delay = Math.min(30_000, 500 * 2 ** this.attempt) * (0.5 + Math.random())
    this.attempt++
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      void this.connect(this.token === null)
    }, delay)
  }
}

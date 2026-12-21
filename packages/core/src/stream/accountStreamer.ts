import type { ConnState } from '../types'
import { messageText, type Timer } from './socket'

export interface AccountMessage {
  type: string
  data: any
  timestamp?: number
}

const HEARTBEAT_MS = 20_000

/**
 * tastytrade account streamer: order / position / balance push notifications.
 * Every outbound message carries `Bearer <access token>`; heartbeats fetch a
 * fresh token each time so the 15-minute expiry never bites.
 */
export class AccountStreamer {
  private ws: WebSocket | null = null
  private stopped = true
  private attempt = 0
  private reqId = 0
  private heartbeatTimer: Timer | null = null
  private reconnectTimer: Timer | null = null
  private accounts: string[] = []
  private lastRx = 0
  private connectedOnce = false

  constructor(
    private readonly url: string,
    private readonly accessToken: () => Promise<string>,
    private readonly onMessage: (m: AccountMessage) => void,
    private readonly onState: (s: ConnState, error?: string) => void,
    /** called after a reconnect so the caller can resync via REST */
    private readonly onReconnected: () => void
  ) {}

  start(accounts: string[]) {
    this.accounts = accounts
    if (!this.stopped) return void this.sendConnect()
    this.stopped = false
    void this.connect()
  }

  stop() {
    this.stopped = true
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer)
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
    this.heartbeatTimer = this.reconnectTimer = null
    const ws = this.ws
    this.ws = null
    if (ws) {
      ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null
      ws.close()
    }
    this.onState('disconnected')
  }

  private async send(action: string, value?: unknown) {
    const token = await this.accessToken()
    if (this.ws?.readyState !== WebSocket.OPEN) return
    const msg: Record<string, unknown> = { action, 'auth-token': `Bearer ${token}`, 'request-id': ++this.reqId }
    if (value !== undefined) msg.value = value
    this.ws.send(JSON.stringify(msg))
  }

  private async sendConnect() {
    try {
      await this.send('connect', this.accounts)
    } catch (e) {
      this.onState('error', (e as Error).message)
    }
  }

  private async connect() {
    if (this.stopped) return
    this.onState('connecting')
    const ws = new WebSocket(this.url)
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
      if (msg.action === 'connect') {
        if (msg.status === 'ok') {
          this.attempt = 0
          this.onState('connected')
          if (!this.heartbeatTimer) {
            this.heartbeatTimer = setInterval(() => {
              void this.send('heartbeat').catch(() => {})
              if (Date.now() - this.lastRx > HEARTBEAT_MS * 3) ws.close()
            }, HEARTBEAT_MS)
          }
          if (this.connectedOnce) this.onReconnected()
          this.connectedOnce = true
        } else {
          this.onState('error', msg.message ?? 'connect rejected')
        }
        return
      }
      if (msg.action === 'heartbeat') return
      if (msg.type && msg.data) this.onMessage(msg as AccountMessage)
    }
    ws.onerror = () => this.onState('error', 'account streamer connection error')
    ws.onclose = () => {
      clearTimeout(handshake)
      if (this.heartbeatTimer) clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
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
}

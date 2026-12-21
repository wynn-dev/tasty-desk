import { Brokerage, HOSTS, HttpTransport, MarketDataHub, type Transport } from '@tasty-desk/core'
import type { AccountSnapshot, ConnectionStatus, Env } from '@tasty-desk/core/types'
import { toCoreEnv, type ServerConfig } from './config'
import type { Store } from './db'
import type { SecretBox } from './secrets'
import { MockTransport } from './sim/transport'

export interface Credentials {
  clientSecret: string
  refreshToken: string
}

export const CREDENTIALS_SECRET = 'tastytrade_credentials'

export function loadCredentials(store: Store, box: SecretBox, env: Env): Credentials | null {
  if (env === 'mock') return null
  const blob = store.getSecret(`${CREDENTIALS_SECRET}:${env}`)
  if (!blob) return null
  const c = JSON.parse(box.decrypt(`${CREDENTIALS_SECRET}:${env}`, blob)) as Credentials
  return c.clientSecret && c.refreshToken ? c : null
}

export function saveCredentials(store: Store, box: SecretBox, env: Exclude<Env, 'mock'>, c: Credentials) {
  const name = `${CREDENTIALS_SECRET}:${env}`
  store.setSecret(name, box.encrypt(name, JSON.stringify(c)))
}

export interface SessionEvents {
  status(s: ConnectionStatus): void
  account(s: AccountSnapshot): void
}

export interface SessionOptions {
  config: ServerConfig
  store: Store
  box: SecretBox
  /** TASTY_FORCE_READONLY=1 or `start --read-only`: locked for the life of the process */
  forceReadOnly: boolean
  /** override the environment (start --simulator) */
  env?: Env
}

const EMPTY: AccountSnapshot = { accounts: [], positions: [], orders: [] }

/**
 * The server's one tastytrade session: brokerage (REST + account streamer),
 * one shared DXLink hub, read-only state. Credentials changes (tdsrv login)
 * restart the brokerage and reconnect DXLink; client connections survive.
 */
export class ServerSession {
  private static seq = 0
  readonly env: Env
  readonly hub: MarketDataHub
  status: ConnectionStatus
  brokerage: Brokerage | null = null
  /** the simulator's REST + streamer emulation, when env is mock */
  sim: MockTransport | null = null
  private listeners = new Set<SessionEvents>()
  private starting: Promise<void> | null = null
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  private stopped = false
  private hubStarted = false

  constructor(private opts: SessionOptions) {
    this.env = opts.env ?? toCoreEnv(opts.config.env)
    this.status = {
      sessionId: ++ServerSession.seq,
      env: this.env,
      hasCredentials: this.env === 'mock',
      readOnly: this.readOnly,
      readOnlyLocked: this.readOnlyLocked,
      api: 'disconnected',
      marketData: 'disconnected',
      account: 'disconnected'
    }
    this.hub = new MarketDataHub(
      () => {
        if (!this.brokerage?.isReady) return Promise.reject(new Error('not connected to tastytrade'))
        return this.brokerage.quoteToken()
      },
      (s, info) =>
        this.setStatus({
          marketData: s,
          marketDataLevel: info?.level ?? this.status.marketDataLevel,
          marketDataError: s === 'error' ? info?.error : undefined
        }),
      opts.config.flushIntervalMs,
      {
        onCandleSnapshot: (key, candles) => {
          // Keep daily history for jobs (volatility, IV rank).
          if (/\{=1?d[,}]/.test(key)) opts.store.saveCandles(key, candles)
        }
      }
    )
  }

  on(l: SessionEvents) {
    this.listeners.add(l)
    return () => this.listeners.delete(l)
  }

  private setStatus(p: Partial<ConnectionStatus>) {
    this.status = { ...this.status, ...p }
    for (const l of this.listeners) l.status(this.status)
  }

  // ------------------------------------------------------------ read-only

  /** Read-only that no client can switch off. */
  get readOnlyLocked(): boolean {
    return this.opts.forceReadOnly || this.opts.config.readOnly
  }

  get readOnly(): boolean {
    return this.readOnlyLocked || this.opts.store.getKv<boolean>('readOnly') === true
  }

  /** Turning read-only on is always allowed; turning it off needs admin and no lock. */
  setReadOnly(on: boolean, isAdmin: boolean) {
    if (!on) {
      if (this.readOnlyLocked)
        throw new Error(
          this.opts.forceReadOnly
            ? 'The server was started read-only (TASTY_FORCE_READONLY / --read-only); it cannot be switched off remotely.'
            : 'Read-only is set in the server config; it cannot be switched off remotely.'
        )
      if (!isAdmin) throw new Error('Only a device with the admin permission can turn read-only off.')
    }
    this.opts.store.setKv('readOnly', on)
    this.setStatus({ readOnly: this.readOnly, readOnlyLocked: this.readOnlyLocked })
  }

  /** Blocks every submit, replace and cancel, from devices and agents alike. */
  guardTrading() {
    if (this.opts.forceReadOnly)
      throw new Error('This server was started read-only (TASTY_FORCE_READONLY); orders cannot be sent, changed or cancelled.')
    if (this.opts.config.readOnly) throw new Error('The server config sets read-only; orders cannot be sent, changed or cancelled.')
    if (this.opts.store.getKv<boolean>('readOnly') === true) throw new Error('Read-only mode is on. Turn it off in Server settings to trade.')
  }

  // ------------------------------------------------------------ lifecycle

  start(): Promise<void> {
    this.stopped = false
    if (!this.starting) this.starting = this.connect().finally(() => (this.starting = null))
    return this.starting
  }

  private async connect() {
    let transport: Transport
    let streamerUrl: string
    if (this.env === 'mock') {
      if (!this.sim) {
        this.sim = new MockTransport()
        await this.sim.start()
      }
      const sim = this.sim
      // The simulator outlives brokerage restarts: hide close() from the brokerage.
      transport = { request: (m, p, o) => sim.request(m, p, o), accessToken: () => sim.accessToken(), close() {} }
      streamerUrl = sim.streamerUrl
    } else {
      let creds: Credentials | null = null
      try {
        creds = loadCredentials(this.opts.store, this.opts.box, this.env)
      } catch (e) {
        this.setStatus({ hasCredentials: false, api: 'error', apiError: `Stored credentials cannot be decrypted: ${(e as Error).message}` })
        return
      }
      if (!creds) {
        this.setStatus({ hasCredentials: false, api: 'disconnected', apiError: 'No tastytrade credentials. On the server run: tdsrv login' })
        return
      }
      transport = new HttpTransport(this.env, creds, (e) => this.setStatus({ api: 'error', apiError: e.message }))
      streamerUrl = HOSTS[this.env].streamer
    }
    const env = this.env
    const b = new Brokerage({
      env,
      transport,
      streamerUrl,
      preferredAccount: this.opts.store.getKv<string>(`selectedAccount:${env}`),
      guardTrading: () => this.guardTrading(),
      onStatus: (p) => this.brokerage === b && this.setStatus(p),
      onAccount: (s) => {
        if (this.brokerage !== b) return
        for (const l of this.listeners) l.account(s)
      },
      onSelectAccount: (acct) => this.opts.store.setKv(`selectedAccount:${env}`, acct)
    })
    this.brokerage = b
    this.setStatus({ sessionId: ++ServerSession.seq, hasCredentials: true })
    try {
      await b.start()
    } catch {
      // Status already carries the error. Retry later unless credentials are bad
      // (a 400/401 from the token endpoint): repeated bad logins get the IP blocked.
      if (this.brokerage !== b || this.stopped) return
      const authBad = /invalid|unauthori|grant|401|400/i.test(this.status.apiError ?? '')
      if (!authBad) this.retryTimer = setTimeout(() => void this.restart(), 30_000)
      return
    }
    if (this.brokerage !== b) return
    if (this.hubStarted) this.hub.restart()
    else this.hub.start()
    this.hubStarted = true
    for (const l of this.listeners) l.account(b.account.snapshot())
  }

  /** Rebuild the brokerage (new credentials); streams to clients keep running. */
  async restart() {
    if (this.retryTimer) clearTimeout(this.retryTimer)
    this.retryTimer = null
    this.brokerage?.stop()
    this.brokerage = null
    this.setStatus({ api: 'disconnected', account: 'disconnected', apiError: undefined, accountError: undefined })
    await this.start()
  }

  stop() {
    this.stopped = true
    if (this.retryTimer) clearTimeout(this.retryTimer)
    this.hub.stop()
    this.hubStarted = false
    this.brokerage?.stop()
    this.brokerage = null
    if (this.sim) this.sim.close()
    this.sim = null
  }

  snapshot(): AccountSnapshot {
    return this.brokerage?.account.snapshot() ?? EMPTY
  }

  need(): Brokerage {
    const b = this.brokerage
    if (!b?.isReady) throw new Error(this.status.hasCredentials ? 'The server is not connected to tastytrade yet' : 'The server has no tastytrade credentials (tdsrv login)')
    return b
  }
}

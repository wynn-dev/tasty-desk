import { Brokerage, HOSTS, HttpTransport, MarketDataHub, type OrderBook, type Transport } from '@tasty-desk/core'
import type { AccountSnapshot, ConnectionStatus, Env, Order } from '@tasty-desk/core/types'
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

/**
 * What `doctor` and `start` say when a login is stored that the loaded master
 * key does not open; null when it opens or none is stored.
 */
export function unreadableLogin(store: Store, box: SecretBox, env: Env, keySource: string): string | null {
  try {
    loadCredentials(store, box, env)
    return null
  } catch {
    return `stored, but this master key cannot open them (key from ${keySource}). Start with the key they were saved with, or save them again: tdsrv login`
  }
}

export function saveCredentials(store: Store, box: SecretBox, env: Exclude<Env, 'mock'>, c: Credentials) {
  const name = `${CREDENTIALS_SECRET}:${env}`
  store.setSecret(name, box.encrypt(name, JSON.stringify(c)))
}

export interface SessionEvents {
  status(s: ConnectionStatus): void
  /** one account's state changed */
  account(s: AccountSnapshot): void
  /** an accepted order version (stream, REST or ack), for the reconciler */
  order?(account: string, o: Order): void
  /** every order of an account in any broker answer, as it arrives (see BrokerageOptions.onOrders) */
  orders?(account: string, orders: Order[]): void
  /** what is known of an account's orders in any session; one listener keeps it */
  orderBook?(account: string): OrderBook
  /** an account finished its REST resync after a stream (re)subscription */
  resynced?(account: string): void
}

export interface SessionOptions {
  config: ServerConfig
  store: Store
  box: SecretBox
  /** TASTY_FORCE_READONLY=1 or `start --read-only`: locked for the life of the process */
  forceReadOnly: boolean
  log?: (line: string) => void
}

const EMPTY: AccountSnapshot = { accounts: [], positions: [], orders: [] }

/**
 * The server's one tastytrade session: brokerage (REST + account streamer),
 * one shared DXLink hub, read-only state. Credentials changes (tdsrv login)
 * restart the brokerage and reconnect DXLink; client connections survive.
 *
 * Lifecycle transitions carry a generation: a restart during a start (or a
 * second restart) supersedes the older attempt instead of joining it, so the
 * session can never be left without a brokerage. `brokerageGen` identifies
 * the brokerage instance; order intents reviewed under one generation are
 * never sent through another.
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
  private connecting: Promise<void> | null = null
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  private stopped = false
  private hubStarted = false
  private simStarting: Promise<MockTransport> | null = null
  /** lifecycle generation: bumps on every (re)start */
  private lifeGen = 0
  /** generation of the current brokerage (0 = none yet) */
  brokerageGen = 0

  constructor(private opts: SessionOptions) {
    this.env = toCoreEnv(opts.config.env)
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
          // Keep daily history for jobs (volatility, IV rank), in the cache of
          // THIS data source only (simulated bars never reach the real cache).
          if (/\{=1?d[,}]/.test(key)) opts.store.keepCandles(this.env, key, candles)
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
  setReadOnly(on: boolean, isAdmin: () => boolean) {
    this.opts.store.exclusive(() => {
      if (!on) {
        if (this.readOnlyLocked)
          throw new Error(
            this.opts.forceReadOnly
              ? 'The server was started read-only (TASTY_FORCE_READONLY / --read-only); it cannot be switched off remotely.'
              : 'Read-only is set in the server config; it cannot be switched off remotely.'
          )
        if (!isAdmin()) throw new Error('Only a device with the admin permission can turn read-only off.')
      }
      this.opts.store.setKv('readOnly', on)
    })
    // Only once it is stored: a failed commit must not tell anyone otherwise.
    this.setStatus({ readOnly: this.readOnly, readOnlyLocked: this.readOnlyLocked })
  }

  /** Blocks every submit, replace and cancel, from devices and agents alike. */
  guardTrading() {
    if (this.opts.forceReadOnly)
      throw new Error('This server was started read-only (TASTY_FORCE_READONLY); orders cannot be sent, changed or cancelled.')
    if (this.opts.config.readOnly) throw new Error('The server config sets read-only; orders cannot be sent, changed or cancelled.')
    if (this.opts.store.getKv<boolean>('readOnly') === true) throw new Error("Read-only mode is on. Turn it off in the app's settings to trade.")
  }

  // ------------------------------------------------------------ lifecycle

  start(): Promise<void> {
    this.stopped = false
    if (this.connecting) return this.connecting
    if (this.brokerage) return Promise.resolve()
    return this.launch()
  }

  private launch(): Promise<void> {
    const gen = ++this.lifeGen
    const p = this.connect(gen).finally(() => {
      if (this.connecting === p) this.connecting = null
    })
    this.connecting = p
    return p
  }

  private superseded(gen: number) {
    return gen !== this.lifeGen || this.stopped
  }

  private async simulator(): Promise<MockTransport> {
    if (this.sim) return this.sim
    if (!this.simStarting)
      this.simStarting = (async () => {
        const sim = new MockTransport((of) => this.opts.store.next(`sim_${of}`))
        // Test-only fault injection for the simulator (never a real broker): a JSON list of SimFault.
        if (process.env.TDSRV_SIM_FAULTS) {
          try {
            sim.faults.push(...JSON.parse(process.env.TDSRV_SIM_FAULTS))
          } catch {
            /* ignore malformed test input */
          }
        }
        await sim.start()
        this.sim = sim
        return sim
      })().finally(() => (this.simStarting = null))
    return this.simStarting
  }

  private async connect(gen: number) {
    let transport: Transport
    let streamerUrl: string
    if (this.env === 'mock') {
      const sim = await this.simulator()
      if (this.superseded(gen)) return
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
      transport = new HttpTransport(this.env, creds, (e) => {
        if (this.superseded(gen)) return
        this.setStatus({ api: 'error', apiError: e.message })
      })
      streamerUrl = HOSTS[this.env].streamer
    }
    if (this.superseded(gen)) return
    const env = this.env
    const b = new Brokerage({
      env,
      transport,
      streamerUrl,
      streamer: { log: this.opts.log },
      onStatus: (p) => this.brokerage === b && this.setStatus(p),
      onAccount: (s) => {
        if (this.brokerage !== b) return
        for (const l of this.listeners) l.account(s)
      },
      onOrders: (acct, orders) => {
        for (const l of this.listeners) l.orders?.(acct, orders)
      },
      // What an order is stays true whichever session heard it.
      onLate: (acct, orders) => (this.brokerage ?? b).hearLate(acct, orders),
      onOrder: (acct, o) => {
        if (this.brokerage !== b) return
        for (const l of this.listeners) l.order?.(acct, o)
      },
      orderBook: [...this.listeners].find((l) => l.orderBook)?.orderBook,
      onResynced: (acct) => {
        if (this.brokerage !== b) return
        for (const l of this.listeners) l.resynced?.(acct)
      }
    })
    this.brokerage?.stop()
    this.brokerage = b
    this.brokerageGen = gen
    this.setStatus({ sessionId: ++ServerSession.seq, hasCredentials: true })
    try {
      await b.start()
    } catch {
      // Status already carries the error. Retry later unless credentials are bad
      // (a 400/401 from the token endpoint): repeated bad logins get the IP blocked.
      if (this.brokerage !== b || this.superseded(gen)) return
      if (!transport.loginError) this.retryTimer = setTimeout(() => void this.restart(), 30_000)
      return
    }
    if (this.brokerage !== b || this.superseded(gen)) return
    // A new brokerage means a new quote token: restart() drops the cached one.
    if (this.hubStarted) this.hub.restart()
    else this.hub.start()
    this.hubStarted = true
    for (const s of b.snapshots()) for (const l of this.listeners) l.account(s)
  }

  /** Rebuild the brokerage (new credentials); streams to clients keep running. Supersedes any start in progress. */
  async restart() {
    if (this.retryTimer) clearTimeout(this.retryTimer)
    this.retryTimer = null
    this.brokerage?.stop()
    this.brokerage = null
    this.setStatus({ api: 'disconnected', account: 'disconnected', apiError: undefined, accountError: undefined, staleOrders: undefined })
    if (this.stopped) return
    await this.launch()
  }

  stop() {
    this.stopped = true
    this.lifeGen++
    if (this.retryTimer) clearTimeout(this.retryTimer)
    this.hub.stop()
    this.hubStarted = false
    this.brokerage?.stop()
    this.brokerage = null
    if (this.sim) this.sim.close()
    this.sim = null
  }

  /** One account's state (default: the first account). */
  snapshot(acct?: string): AccountSnapshot {
    const b = this.brokerage
    if (!b?.isReady) return EMPTY
    const a = acct && b.account(acct) ? acct : b.accounts[0]?.accountNumber
    return a ? b.snapshot(a) : { ...EMPTY, accounts: b.accounts }
  }

  snapshots(): AccountSnapshot[] {
    const b = this.brokerage
    return b?.isReady ? b.snapshots() : []
  }

  need(): Brokerage {
    const b = this.brokerage
    if (!b?.isReady) throw new Error(this.status.hasCredentials ? 'The server is not connected to tastytrade yet' : 'The server has no tastytrade credentials (tdsrv login)')
    return b
  }
}

import { randomUUID } from 'node:crypto'
import { toApiBracket, toApiOrder, validateBracket, validateOrder } from '@shared/orders'
import type {
  AccountSnapshot,
  BracketRequest,
  ConnectionStatus,
  DryRunResult,
  Env,
  Instrument,
  OptionChain,
  OrderRequest,
  SubmitResult,
  Watchlist
} from '@shared/types'
import { AccountStore } from './account'
import { ApiError, HOSTS, HttpTransport, type Transport } from './api/http'
import { TastyApi } from './api/tasty'
import { MockTransport } from './mock/transport'
import { FORCE_READ_ONLY, store } from './settings'
import { AccountStreamer } from './stream/accountStreamer'
import { MarketDataHub } from './stream/marketData'
import { SymbolResolver } from './symbols'

export interface SessionEvents {
  status(s: ConnectionStatus): void
  account(s: AccountSnapshot): void
}

const n = (v: unknown) => {
  const x = Number(v)
  return Number.isFinite(x) ? x : undefined
}
const signed = (v: unknown, effect: unknown) => {
  const x = n(v)
  return x === undefined ? undefined : effect === 'Debit' ? -x : x
}

function etDate(offsetDays = 0) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(Date.now() + offsetDays * 86400_000)
}

/** Everything bound to one environment + credential set. Recreated on switch. */
export class Session {
  private static seq = 0
  readonly env: Env
  status: ConnectionStatus
  private transport: Transport | null = null
  api: TastyApi | null = null
  resolver: SymbolResolver | null = null
  account: AccountStore | null = null
  readonly md: MarketDataHub
  private acctStream: AccountStreamer | null = null
  private disposed = false

  constructor(private events: SessionEvents) {
    this.env = store.settings.env
    const creds = store.loadCredentials(this.env)
    this.status = {
      sessionId: ++Session.seq,
      env: this.env,
      hasCredentials: this.env === 'mock' || !!creds,
      readOnly: store.settings.readOnly,
      api: 'disconnected',
      marketData: 'disconnected',
      account: 'disconnected'
    }
    this.md = new MarketDataHub(
      () => {
        if (!this.api) return Promise.reject(new Error('not connected'))
        return this.api.quoteToken()
      },
      (s, info) =>
        this.setStatus({
          marketData: s,
          marketDataLevel: info?.level ?? this.status.marketDataLevel,
          marketDataError: s === 'error' ? info?.error : undefined
        }),
      store.settings.flushIntervalMs
    )
  }

  private setStatus(p: Partial<ConnectionStatus>) {
    this.status = { ...this.status, ...p }
    if (!this.disposed) this.events.status(this.status)
  }

  async start() {
    const env = this.env
    let streamerUrl: string
    if (env === 'mock') {
      const t = new MockTransport()
      await t.start()
      this.transport = t
      streamerUrl = t.streamerUrl
    } else {
      const creds = store.loadCredentials(env)
      if (!creds) {
        this.setStatus({ api: 'disconnected', apiError: 'No credentials configured' })
        return
      }
      this.transport = new HttpTransport(env, creds, (e) => this.setStatus({ api: 'error', apiError: e.message }))
      streamerUrl = HOSTS[env].streamer
    }
    this.api = new TastyApi(this.transport)
    this.resolver = new SymbolResolver(this.api)
    this.account = new AccountStore(this.api, this.resolver, (s) => !this.disposed && this.events.account(s))
    this.setStatus({ api: 'connecting' })
    try {
      await this.transport.accessToken()
      await this.account.load(store.selectedAccount(env))
      if (this.disposed) return
      this.setStatus({ api: 'connected', apiError: undefined })
    } catch (e) {
      this.setStatus({ api: 'error', apiError: (e as Error).message })
      return
    }
    this.md.start()
    const t = this.transport
    this.acctStream = new AccountStreamer(
      streamerUrl,
      () => t.accessToken(),
      (m) => this.account?.apply(m),
      (s, err) => this.setStatus({ account: s, accountError: err }),
      () => void this.account?.resync().catch(() => {})
    )
    this.acctStream.start(this.account.accounts.map((a) => a.accountNumber))
  }

  stop() {
    this.disposed = true
    this.md.stop()
    this.acctStream?.stop()
    this.account?.dispose()
    this.transport?.close()
  }

  private need<T>(v: T | null): T {
    if (!v) throw new Error(this.status.hasCredentials ? 'Not connected yet' : 'Add your tastytrade credentials first')
    return v
  }

  // ------------------------------------------------------------ lookups

  resolve(input: string): Promise<Instrument> {
    return this.need(this.resolver).resolve(input)
  }

  search(q: string) {
    return this.need(this.api).search(q)
  }

  async chain(u: Instrument): Promise<OptionChain> {
    const api = this.need(this.api)
    if (u.instrumentType === 'Future' || u.symbol.startsWith('/')) {
      const product = u.underlying ?? u.symbol.replace(/[FGHJKMNQUVXZ]\d{1,2}$/, '')
      return api.futuresChain(product)
    }
    return api.equityChain(u.symbol)
  }

  async remoteWatchlists(): Promise<Watchlist[]> {
    const lists = await this.need(this.api).watchlists()
    const resolver = this.need(this.resolver)
    for (const wl of lists) {
      const out = []
      for (const item of wl.items) {
        try {
          const inst = await resolver.resolve(item.symbol)
          out.push({ symbol: inst.symbol, instrumentType: inst.instrumentType, streamerSymbol: inst.streamerSymbol })
        } catch {
          /* skip symbols that no longer resolve */
        }
      }
      wl.items = out
    }
    return lists
  }

  /** Every order in the selected account since midnight ET (fetched, not cached). */
  async todayOrders() {
    return this.need(this.api).ordersSince(this.acct(), etDate())
  }

  async selectAccount(acct: string) {
    await this.need(this.account).select(acct)
    store.setSelectedAccount(this.env, acct)
  }

  // ------------------------------------------------------------ orders

  private acct() {
    const a = this.need(this.account).selected
    if (!a) throw new Error('No account selected')
    return a
  }

  /** Blocks every state-changing order call: submit, replace and cancel (also used by the MCP server). */
  guardTrading() {
    if (FORCE_READ_ONLY) throw new Error('This session was started read-only (TASTY_FORCE_READONLY); orders cannot be sent, changed or cancelled.')
    if (store.settings.readOnly) throw new Error('Read-only mode is on. Disable it in Connection settings to trade.')
  }

  private mapDryRun(raw: any): DryRunResult {
    const d = raw?.data ?? {}
    const bpe = d['buying-power-effect'] ?? {}
    const fee = d['fee-calculation'] ?? {}
    const errors = (d.errors ?? []).map((e: any) => ({ code: e.code, message: e.message }))
    return {
      ok: errors.length === 0,
      errors,
      warnings: (d.warnings ?? []).map((w: any) => ({ code: w.code, message: w.message })),
      buyingPowerChange: signed(bpe['change-in-buying-power'], bpe['change-in-buying-power-effect']),
      newBuyingPower: signed(bpe['new-buying-power'], bpe['new-buying-power-effect']),
      marginChange: signed(bpe['change-in-margin-requirement'], bpe['change-in-margin-requirement-effect']),
      fees: n(fee['total-fees']),
      raw: d
    }
  }

  private dryRunError(e: unknown): DryRunResult {
    if (e instanceof ApiError)
      return { ok: false, errors: e.errors.length ? e.errors : [{ code: e.code ?? String(e.status), message: e.message }], warnings: [] }
    return { ok: false, errors: [{ code: 'client', message: (e as Error).message }], warnings: [] }
  }

  async dryRun(o: OrderRequest): Promise<DryRunResult> {
    const errs = validateOrder(o)
    if (errs.length) return { ok: false, errors: errs.map((m) => ({ code: 'client', message: m })), warnings: [] }
    try {
      return this.mapDryRun(await this.need(this.api).dryRun(this.acct(), toApiOrder(o)))
    } catch (e) {
      return this.dryRunError(e)
    }
  }

  async dryRunBracket(b: BracketRequest): Promise<DryRunResult> {
    const errs = validateBracket(b)
    if (errs.length) return { ok: false, errors: errs.map((m) => ({ code: 'client', message: m })), warnings: [] }
    try {
      return this.mapDryRun(await this.need(this.api).dryRunComplex(this.acct(), toApiBracket(b, 'dry-run')))
    } catch (e) {
      return this.dryRunError(e)
    }
  }

  /**
   * Submit with a unique external-identifier. On an uncertain outcome
   * (timeout / 5xx) look the order up before reporting, never auto-resubmit.
   */
  private async place(
    externalIdentifier: string,
    send: () => Promise<any>,
    extract: (data: any) => { orderId?: string; complexOrderId?: string; raw?: any[] }
  ): Promise<SubmitResult> {
    try {
      const res = await send()
      const out = extract(res?.data ?? {})
      for (const o of out.raw ?? []) this.account?.upsertOrder(o)
      return { ok: true, externalIdentifier, orderId: out.orderId, complexOrderId: out.complexOrderId }
    } catch (e) {
      if (e instanceof ApiError && e.uncertain) {
        const found = await this.verify(externalIdentifier)
        if (found) return { ok: true, externalIdentifier, orderId: found, verified: true }
        return {
          ok: false,
          externalIdentifier,
          error: `Submission outcome was unclear (${e.message}). No matching order was found, so it was most likely not placed. Check Orders before retrying.`
        }
      }
      const msg = e instanceof ApiError && e.errors.length ? e.errors.map((x) => x.message).join('; ') : (e as Error).message
      return { ok: false, externalIdentifier, error: msg }
    }
  }

  private async verify(ext: string): Promise<string | undefined> {
    const api = this.need(this.api)
    const acct = this.acct()
    for (let i = 0; i < 3; i++) {
      await new Promise((r) => setTimeout(r, 1000 * (i + 1)))
      const local = this.account?.findOrderByExternalId(ext)
      if (local) return local.id
      try {
        const [live, recent] = await Promise.all([api.liveOrders(acct), api.ordersSince(acct, etDate(-1))])
        const hit = [...live, ...recent].find((o) => o.externalIdentifier === ext)
        if (hit) return hit.id
      } catch {
        /* keep trying */
      }
    }
    return undefined
  }

  async submit(o: OrderRequest): Promise<SubmitResult> {
    this.guardTrading()
    const errs = validateOrder(o)
    const ext = `td-${randomUUID()}`
    if (errs.length) return { ok: false, externalIdentifier: ext, error: errs.join('; ') }
    const api = this.need(this.api)
    const acct = this.acct()
    return this.place(ext, () => api.submit(acct, toApiOrder(o, ext)), (d) => ({ orderId: d.order?.id ? String(d.order.id) : undefined, raw: [d.order] }))
  }

  async submitBracket(b: BracketRequest): Promise<SubmitResult> {
    this.guardTrading()
    const errs = validateBracket(b)
    const ext = `td-${randomUUID()}`
    if (errs.length) return { ok: false, externalIdentifier: ext, error: errs.join('; ') }
    const api = this.need(this.api)
    const acct = this.acct()
    return this.place(ext, () => api.submitComplex(acct, toApiBracket(b, ext)), (d) => {
      const co = d['complex-order'] ?? {}
      return {
        complexOrderId: co.id !== undefined ? String(co.id) : undefined,
        orderId: co['trigger-order']?.id !== undefined ? String(co['trigger-order'].id) : undefined,
        raw: [co['trigger-order'], ...(co.orders ?? [])]
      }
    })
  }

  async replace(orderId: string, o: OrderRequest): Promise<SubmitResult> {
    this.guardTrading()
    const ext = `td-${randomUUID()}`
    const api = this.need(this.api)
    const acct = this.acct()
    const body = toApiOrder(o, ext)
    delete body.legs // replacement keeps the original legs
    return this.place(ext, () => api.replace(acct, orderId, body), (d) => ({ orderId: d.id ? String(d.id) : undefined, raw: [d] }))
  }

  async cancel(orderId: string) {
    try {
      this.guardTrading()
      const res = await this.need(this.api).cancel(this.acct(), orderId)
      if (res?.data) this.account?.upsertOrder(res.data)
      return { ok: true }
    } catch (e) {
      return { ok: false, error: (e as Error).message }
    }
  }

  async cancelComplex(id: string) {
    try {
      this.guardTrading()
      await this.need(this.api).cancelComplex(this.acct(), id)
      return { ok: true }
    } catch (e) {
      return { ok: false, error: (e as Error).message }
    }
  }
}

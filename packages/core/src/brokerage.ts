import { toApiBracket, toApiOrder, validateBracket, validateOrder } from './orders'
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
} from './types'
import { AccountStore } from './account'
import { ApiError, type Transport } from './api/http'
import { TastyApi } from './api/tasty'
import { AccountStreamer } from './stream/accountStreamer'
import { SymbolResolver } from './symbolResolver'

export interface BrokerageOptions {
  env: Env
  transport: Transport
  /** account streamer websocket URL */
  streamerUrl: string
  /** previously selected account, if any */
  preferredAccount?: string
  /** Throws when trading is blocked (read-only). Checked before every submit, replace and cancel. */
  guardTrading(): void
  onStatus(p: Partial<ConnectionStatus>): void
  onAccount(s: AccountSnapshot): void
  onSelectAccount?(accountNumber: string): void
  /** delay between verification lookups after an uncertain submit (tests shorten it) */
  verifyDelayMs?: number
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

/**
 * Everything bound to one tastytrade login: REST, symbol resolver, account
 * store and account streamer, plus order placement with the safety rules:
 * unique external identifier per submission, never auto-retry a POST, and
 * verify uncertain outcomes by looking the order up.
 */
export class Brokerage {
  readonly env: Env
  readonly api: TastyApi
  readonly resolver: SymbolResolver
  readonly account: AccountStore
  private acctStream: AccountStreamer | null = null
  private disposed = false
  private ready = false

  constructor(private opts: BrokerageOptions) {
    this.env = opts.env
    this.api = new TastyApi(opts.transport)
    this.resolver = new SymbolResolver(this.api)
    this.account = new AccountStore(this.api, this.resolver, (s) => !this.disposed && opts.onAccount(s))
  }

  get transport() {
    return this.opts.transport
  }

  get isReady() {
    return this.ready
  }

  /** Authenticate, load accounts, then start the account streamer. */
  async start() {
    this.opts.onStatus({ api: 'connecting' })
    try {
      await this.opts.transport.accessToken()
      await this.account.load(this.opts.preferredAccount)
      if (this.disposed) return
      this.ready = true
      this.opts.onStatus({ api: 'connected', apiError: undefined })
    } catch (e) {
      this.opts.onStatus({ api: 'error', apiError: (e as Error).message })
      throw e
    }
    const t = this.opts.transport
    this.acctStream = new AccountStreamer(
      this.opts.streamerUrl,
      () => t.accessToken(),
      (m) => this.account.apply(m),
      (s, err) => !this.disposed && this.opts.onStatus({ account: s, accountError: err }),
      () => void this.account.resync().catch(() => {})
    )
    this.acctStream.start(this.account.accounts.map((a) => a.accountNumber))
  }

  stop() {
    this.disposed = true
    this.acctStream?.stop()
    this.account.dispose()
    this.opts.transport.close()
  }

  quoteToken() {
    return this.api.quoteToken()
  }

  private need<T>(v: T): T {
    if (!this.ready) throw new Error('Not connected to tastytrade yet')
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
    this.opts.onSelectAccount?.(acct)
  }

  // ------------------------------------------------------------ orders

  private acct() {
    const a = this.need(this.account).selected
    if (!a) throw new Error('No account selected')
    return a
  }

  /** Blocks every state-changing order call: submit, replace and cancel (also used by the MCP server). */
  guardTrading() {
    this.opts.guardTrading()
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
      for (const o of out.raw ?? []) this.account.upsertOrder(o)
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
      await new Promise((r) => setTimeout(r, (this.opts.verifyDelayMs ?? 1000) * (i + 1)))
      const local = this.account.findOrderByExternalId(ext)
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
    const ext = `td-${crypto.randomUUID()}`
    if (errs.length) return { ok: false, externalIdentifier: ext, error: errs.join('; ') }
    const api = this.need(this.api)
    const acct = this.acct()
    return this.place(ext, () => api.submit(acct, toApiOrder(o, ext)), (d) => ({ orderId: d.order?.id ? String(d.order.id) : undefined, raw: [d.order] }))
  }

  async submitBracket(b: BracketRequest): Promise<SubmitResult> {
    this.guardTrading()
    const errs = validateBracket(b)
    const ext = `td-${crypto.randomUUID()}`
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
    const ext = `td-${crypto.randomUUID()}`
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
      if (res?.data) this.account.upsertOrder(res.data)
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

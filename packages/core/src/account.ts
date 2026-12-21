import type { Account, AccountSnapshot, Balances, Order, Position } from './types'
import { mapBalances, mapOrder, mapPosition, type TastyApi } from './api/tasty'
import type { AccountMessage } from './stream/accountStreamer'
import type { SymbolResolver } from './symbolResolver'

const TERMINAL = new Set(['Filled', 'Cancelled', 'Expired', 'Rejected', 'Removed', 'Partially Removed'])
const KEEP_TERMINAL_MS = 24 * 3600_000

/** Holds account state for the session; streamer messages patch it in place. */
export class AccountStore {
  accounts: Account[] = []
  selected?: string
  balances?: Balances
  private positions = new Map<string, Position>()
  private orders = new Map<string, Order>()
  private emitTimer: ReturnType<typeof setTimeout> | null = null
  private resyncing: Promise<void> | null = null

  constructor(
    private api: TastyApi,
    private resolver: SymbolResolver,
    private onChange: (s: AccountSnapshot) => void
  ) {}

  async load(preferred?: string) {
    this.accounts = await this.api.accounts()
    this.selected =
      (preferred && this.accounts.find((a) => a.accountNumber === preferred)?.accountNumber) ||
      this.accounts[0]?.accountNumber
    await this.resync()
  }

  async select(acct: string) {
    if (!this.accounts.some((a) => a.accountNumber === acct)) throw new Error(`Unknown account ${acct}`)
    this.selected = acct
    await this.resync()
  }

  resync(): Promise<void> {
    if (!this.resyncing) {
      this.resyncing = this.doResync().finally(() => {
        this.resyncing = null
      })
    }
    return this.resyncing
  }

  private async doResync() {
    const acct = this.selected
    if (!acct) return this.emit()
    const [balances, positions, orders] = await Promise.all([
      this.api.balances(acct),
      this.api.positions(acct),
      this.api.liveOrders(acct)
    ])
    if (acct !== this.selected) return
    this.balances = balances
    this.positions = new Map(positions.map((p) => [p.key, p]))
    this.orders = new Map(orders.map((o) => [o.id, o]))
    await this.annotate([...this.positions.values()])
    this.emit()
  }

  /** Attach streamer symbols so the renderer can subscribe marks. */
  private async annotate(ps: Position[]) {
    await Promise.all(
      ps.map(async (p) => {
        if (p.streamerSymbol) return
        try {
          p.streamerSymbol = (await this.resolver.resolveTyped(p.symbol, p.instrumentType)).streamerSymbol
        } catch {
          p.streamerSymbol = p.symbol
        }
      })
    )
  }

  apply(m: AccountMessage) {
    const acct = m.data?.['account-number']
    if (acct && acct !== this.selected) return
    switch (m.type) {
      case 'Order': {
        const o = mapOrder(m.data)
        this.orders.set(o.id, o)
        break
      }
      case 'CurrentPosition': {
        const p = mapPosition(m.data)
        if (p.quantity === 0) this.positions.delete(p.key)
        else {
          const prev = this.positions.get(p.key)
          p.streamerSymbol = prev?.streamerSymbol
          this.positions.set(p.key, p)
          if (!p.streamerSymbol) void this.annotate([p]).then(() => this.emit())
        }
        break
      }
      case 'AccountBalance':
        this.balances = mapBalances(m.data)
        break
      default:
        return
    }
    this.emit()
  }

  /** Track an order we just placed before the streamer echoes it. */
  upsertOrder(raw: any) {
    if (!raw) return
    const o = mapOrder(raw)
    if (o.accountNumber && o.accountNumber !== this.selected) return
    this.orders.set(o.id, o)
    this.emit()
  }

  snapshot(): AccountSnapshot {
    const cutoff = Date.now() - KEEP_TERMINAL_MS
    const orders = [...this.orders.values()]
      .filter((o) => !TERMINAL.has(o.status) || (o.updatedAt ?? Date.now()) > cutoff)
      .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0) || Number(b.id) - Number(a.id))
    return {
      accounts: this.accounts,
      selected: this.selected,
      balances: this.balances,
      positions: [...this.positions.values()],
      orders
    }
  }

  findOrderByExternalId(ext: string): Order | undefined {
    for (const o of this.orders.values()) if (o.externalIdentifier === ext) return o
    return undefined
  }

  quantityOf(symbol: string): number {
    for (const p of this.positions.values()) if (p.symbol === symbol) return p.quantity
    return 0
  }

  private emit() {
    if (this.emitTimer) return
    this.emitTimer = setTimeout(() => {
      this.emitTimer = null
      this.onChange(this.snapshot())
    }, 50)
  }

  dispose() {
    if (this.emitTimer) clearTimeout(this.emitTimer)
  }
}

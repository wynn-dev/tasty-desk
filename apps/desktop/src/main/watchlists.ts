import { ERR, type RpcError, type TastyDeskClient } from '@tasty-desk/protocol'
import type { SyncedWatchlists, Watchlist } from '@shared/types'
import { applyEdit, editOwn, mergeOwn, withUniqueNames, type WatchlistEdit, type WatchlistsView } from '@shared/watchlists'

/** What a desktop shows, and gives a server without any lists, when it never had lists. */
const DEFAULT_LISTS: Watchlist[] = [
  {
    name: 'Main',
    items: ['SPY', 'QQQ', 'IWM', 'AAPL', 'MSFT', 'NVDA', 'TSLA', 'AMZN', 'META', 'GOOGL'].map((s) => ({
      symbol: s,
      instrumentType: 'Equity' as const,
      streamerSymbol: s
    }))
  }
]

type Client = Pick<TastyDeskClient, 'state' | 'features' | 'on' | 'call'>

/**
 * The desktop's one copy of the server's watchlists, which every paired device
 * shares. Read on every connect, kept current by the server's `watchlists`
 * event. An edit shows at once and is written with the revision it was made
 * on; when another device was first, it is made again on the newest lists.
 * Without a server the lists can be read, not changed.
 */
export class WatchlistSync {
  /** the server's lists; rev -1 = the ones last shown, not read on this connection yet */
  private saved: SyncedWatchlists
  /** this computer's lists from before it used the server's: part of every write until one is taken, then gone for good */
  private own: Watchlist[] | undefined
  /** edits shown but not answered yet, in order */
  private pending: WatchlistEdit[] = []
  private problem: string | undefined
  private client: Client | null = null
  private offs: (() => void)[] = []
  private queue: Promise<unknown> = Promise.resolve()
  private last = ''

  constructor(
    initial: { cached?: Watchlist[]; own?: Watchlist[] },
    private opts: { notify: (v: WatchlistsView) => void; keepOwn: (own: Watchlist[] | undefined) => void; retryMs?: number }
  ) {
    this.own = initial.own && withUniqueNames(initial.own)
    this.saved = this.unread(initial.cached)
    this.last = JSON.stringify(this.view())
  }

  view(): WatchlistsView {
    return { lists: this.pending.reduce(applyEdit, this.base()), locked: this.locked(), problem: this.problem }
  }

  /** The server's lists alone, for the next start: this computer's own are kept apart until a server has them. */
  forCache(): Watchlist[] {
    return this.saved.lists
  }

  attach(c: Client) {
    this.detach()
    this.client = c
    this.offs = [
      c.on('ready', () => {
        // Another server, or a restored one, counts its own revisions.
        this.saved = { ...this.saved, rev: -1 }
        this.problem = undefined
        void this.read(c)
      }),
      c.on('state', () => this.changed()),
      c.on('watchlists', (w) => {
        this.take(w)
        this.changed()
      })
    ]
    if (c.state === 'ready') void this.read(c)
  }

  /** Another server: the lists of the one before are not shown there, nor sent to it. */
  reset() {
    this.saved = this.unread()
    this.problem = undefined
    this.changed()
  }

  /** The last lists stay readable. */
  detach() {
    for (const off of this.offs) off()
    this.offs = []
    this.client = null
    this.changed()
  }

  /** Resolves once the server has the edit; otherwise it is taken back, and the error says why. */
  async edit(e: WatchlistEdit): Promise<void> {
    const c = this.client
    const locked = this.locked()
    if (!c || locked) throw new Error(locked)
    this.pending.push(e)
    this.changed()
    try {
      await this.inTurn(() => this.write(c, e))
    } catch (err) {
      const { code, message } = err as RpcError
      if (code !== ERR.connectionLost && code !== ERR.timeout) throw new Error(`Not saved: ${message}`)
      // It may have been saved: the lists as read next say so.
      if (c.state === 'ready') void this.read(c)
      throw new Error('The server did not answer. Check the list: this change may not be saved.')
    } finally {
      this.pending.splice(this.pending.indexOf(e), 1)
      this.changed()
    }
  }

  private locked(): string | undefined {
    if (this.client?.state !== 'ready') return 'Offline: lists can be changed once the server is connected.'
    if (!this.client.features.includes('watchlists')) return 'This server does not keep watchlists. Update it to change them.'
    return undefined
  }

  /** What is shown until the server's lists are read. */
  private unread(cached?: Watchlist[]): SyncedWatchlists {
    return { lists: cached ?? (this.own ? [] : DEFAULT_LISTS), rev: -1 }
  }

  private base(): Watchlist[] {
    return this.own ? mergeOwn(this.saved.lists, this.own) : this.saved.lists
  }

  private changed() {
    const v = this.view()
    const json = JSON.stringify(v)
    if (json === this.last) return
    this.last = json
    this.opts.notify(v)
  }

  /** The server's lists, unless newer ones came first. A server that never had any gets the ones shown here. */
  private take(w: SyncedWatchlists) {
    if (w.rev < this.saved.rev) return
    this.saved = w.rev === 0 && !w.lists.length ? { lists: this.saved.lists, rev: 0 } : w
  }

  /** One at a time, each on the lists the one before left. */
  private inTurn<T>(run: () => Promise<T>): Promise<T> {
    const turn = this.queue.then(run)
    this.queue = turn.catch(() => {})
    return turn
  }

  private read(c: Client): Promise<void> {
    return this.inTurn(async () => {
      if (c !== this.client || c.state !== 'ready' || !c.features.includes('watchlists')) return
      try {
        const w = await c.call('watchlists.get')
        if (c !== this.client) return
        this.take(w)
      } catch (e) {
        console.warn('[watchlists] not read:', (e as Error).message)
        setTimeout(() => c === this.client && void this.read(c), this.opts.retryMs ?? 5000)
        return
      }
      if (this.own || this.saved.rev === 0) {
        try {
          await this.write(c)
        } catch (e) {
          // After a lost connection it goes out again on the next one.
          if (c === this.client && c.state === 'ready') this.problem = `The lists of this computer are not on the server yet: ${(e as Error).message}`
        }
      }
      this.changed()
    })
  }

  /** The lists to write: with this computer's own, or `apart` from them. */
  private edited(e: WatchlistEdit | undefined, apart: boolean): Watchlist[] {
    const base = this.base()
    if (!e) return base
    if (!apart) return applyEdit(base, e)
    // Imported lists are named past this computer's own too, or they would become one with them later.
    if (e.op === 'import') return [...this.saved.lists, ...applyEdit(base, e).slice(base.length)]
    return applyEdit(this.saved.lists, e)
  }

  /**
   * Write the lists with `e` made on them; with no edit, the ones the server
   * does not have yet. When the server refuses them with this computer's own
   * (too many symbols), `e` is made on the two apart, so the lists can be
   * trimmed until they fit together.
   */
  private async write(c: Client, e?: WatchlistEdit): Promise<void> {
    let apart = false
    for (let attempt = 0; attempt < 5; attempt++) {
      if (c !== this.client) throw new Error('the server connection changed.')
      const lists = this.edited(e, apart)
      try {
        if (lists !== this.saved.lists || (!apart && this.saved.rev <= 0)) {
          const w = await c.call('watchlists.set', { lists, baseRev: this.saved.rev })
          if (c !== this.client) return
          this.take(w)
        }
        if (!apart) this.problem = undefined
        if (this.own) {
          this.own = apart && e ? editOwn(this.own, e) : undefined
          this.opts.keepOwn(this.own)
        }
        return
      } catch (err) {
        const { code } = err as RpcError
        if (code === ERR.badRequest && e && this.own && !apart) {
          apart = true
          continue
        }
        if (code !== ERR.conflict) throw err
        const w = await c.call('watchlists.get')
        if (c === this.client) this.take(w)
      }
    }
    throw new Error('the lists kept changing on another device.')
  }
}

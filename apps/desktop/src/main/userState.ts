import type { UserStateEntry } from '@shared/desktop'
import { DEFAULT_SYMBOL_STATE, isSymbolState, mergeSymbolState } from '@tasty-desk/charts'
import { ERR, RpcError, type TastyDeskClient } from '@tasty-desk/protocol'

/**
 * The desktop's copy of the server's user state (chart drawings and
 * indicators per symbol, …). Windows read it synchronously at boot; writes go
 * to every other window at once and to the server, which pushes them to the
 * owner's other devices. Writes made while offline are kept (and cached on
 * disk) and sent after reconnecting; chart edits merge against their saved base.
 */
export class UserStateSync {
  private entries = new Map<string, UserStateEntry>()
  private pending = new Set<string>()
  private client: TastyDeskClient | null = null
  private offs: (() => void)[] = []
  private inflight = new Set<string>()
  private bases = new Map<string, UserStateEntry>()

  constructor(
    initial: { entries: UserStateEntry[]; pending: string[]; chartBases?: UserStateEntry[] },
    /** a value changed: tell the windows (except the one that wrote it) */
    private notify: (e: UserStateEntry, exceptWebContents?: number) => void,
    private onDirty: () => void
  ) {
    for (const e of initial.entries) this.entries.set(e.key, e)
    for (const e of initial.chartBases ?? []) this.bases.set(e.key, e)
    for (const k of initial.pending) if (this.entries.has(k)) this.pending.add(k)
  }

  all(): UserStateEntry[] {
    return [...this.entries.values()]
  }

  pendingKeys(): string[] {
    return [...this.pending]
  }

  chartBases(): UserStateEntry[] {
    return [...this.bases.values()]
  }

  attach(client: TastyDeskClient) {
    for (const off of this.offs) off()
    this.inflight = new Set()
    this.client = client
    this.offs = [
      client.on('ready', () => void this.resync()),
      client.on('userState', (e) => this.apply(e))
    ]
    if (client.state === 'ready') void this.resync()
  }

  detach() {
    for (const off of this.offs) off()
    this.offs = []
    this.client = null
  }

  reset() {
    this.entries.clear()
    this.pending.clear()
    this.inflight = new Set()
    this.bases.clear()
  }

  /** A window changed a value. */
  set(key: string, value: unknown, fromWebContents?: number, source?: unknown) {
    const prev = this.entries.get(key)
    if (key.startsWith('chart/') && isSymbolState(value)) {
      if (!this.pending.has(key) && prev) this.bases.set(key, prev)
      // A server event can reach main before the window sends its edit.
      if (isSymbolState(source)) {
        const merged = mergeSymbolState(source, value, isSymbolState(prev?.value) ? prev.value : DEFAULT_SYMBOL_STATE)
        if (JSON.stringify(merged) !== JSON.stringify(value)) fromWebContents = undefined
        value = merged
      }
    }
    const e: UserStateEntry = { key, value, rev: prev?.rev ?? 0, updatedAt: new Date().toISOString(), ...(value === null && { deleted: true }) }
    if (e.deleted) this.entries.delete(key)
    else this.entries.set(key, e)
    this.notify(e, fromWebContents)
    this.pending.add(key)
    this.onDirty()
    this.push(key)
  }

  /** From the server: another device (or our other connection) wrote it. */
  private apply(e: UserStateEntry) {
    // Pending charts reconcile with the server on a revision conflict.
    if (this.pending.has(e.key)) return
    const cur = this.entries.get(e.key)
    if (cur && cur.rev >= e.rev && cur.rev > 0) return
    if (e.deleted) this.entries.delete(e.key)
    else this.entries.set(e.key, e)
    this.notify(e)
    this.onDirty()
  }

  private async resync() {
    const c = this.client
    if (!c || c.state !== 'ready') return
    try {
      const { entries, rev } = await c.call('state.get', {})
      if (this.client !== c) return
      const seen = new Set<string>()
      for (const e of entries) {
        seen.add(e.key)
        this.apply(e)
      }
      // Deleted on the server while we were away (and not touched here since).
      for (const [k, e] of this.entries) if (!seen.has(k) && !this.pending.has(k) && e.rev > 0 && e.rev <= rev) this.apply({ ...e, value: null, deleted: true, rev: e.rev + 1 })
      for (const k of this.pending) this.push(k)
    } catch (e) {
      console.warn('[state] resync failed:', (e as Error).message)
    }
  }

  /** Serialize writes per key so the next edit starts at the acknowledged revision. */
  private async push(key: string) {
    const c = this.client
    const busy = this.inflight
    if (!c || c.state !== 'ready' || busy.has(key)) return
    busy.add(key)
    const active = () => this.client === c && busy === this.inflight
    try {
      while (active() && this.pending.has(key)) {
        const sent = this.entries.get(key)
        const chart = key.startsWith('chart/') && isSymbolState(sent?.value)
        try {
          const saved = sent
            ? await c.call('state.set', { key, value: sent.value, baseRev: chart ? sent.rev : undefined })
            : await c.call('state.delete', { key })
          if (!active()) return
          const now = this.entries.get(key)
          if (now === sent) {
            if (now) this.entries.set(key, saved)
            this.pending.delete(key)
            this.bases.delete(key)
          } else if (now) {
            this.entries.set(key, { ...now, rev: saved.deleted ? 0 : saved.rev })
            if (chart) this.bases.set(key, saved)
          }
        } catch (err) {
          if (!chart || !(err instanceof RpcError && err.code === ERR.conflict)) throw err
          const { entries } = await c.call('state.get', { keys: [key] })
          if (!active()) return
          const now = this.entries.get(key)
          if (!now || !isSymbolState(now.value)) continue
          const base = this.bases.get(key)?.value
          const remote = entries[0]
          const value = mergeSymbolState(
            isSymbolState(base) ? base : DEFAULT_SYMBOL_STATE,
            now.value,
            isSymbolState(remote?.value) ? remote.value : DEFAULT_SYMBOL_STATE
          )
          if (remote) this.bases.set(key, remote)
          else this.bases.delete(key)
          const merged = { ...now, value, rev: remote?.rev ?? 0 }
          this.entries.set(key, merged)
          this.notify(merged)
        }
        this.onDirty()
      }
    } catch (err) {
      console.warn(`[state] could not save ${key}: ${(err as Error).message}`)
    } finally {
      busy.delete(key)
    }
  }
}

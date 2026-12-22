import type { UserStateEntry } from '@shared/desktop'
import type { TastyDeskClient } from '@tasty-desk/protocol'

/**
 * The desktop's copy of the server's user state (chart drawings and
 * indicators per symbol, …). Windows read it synchronously at boot; writes go
 * to every other window at once and to the server, which pushes them to the
 * owner's other devices. Writes made while offline are kept (and cached on
 * disk) and sent after reconnecting; last write wins, like on the server.
 */
export class UserStateSync {
  private entries = new Map<string, UserStateEntry>()
  private pending = new Set<string>()
  private client: TastyDeskClient | null = null
  private offs: (() => void)[] = []
  private inflight = new Map<string, number>()

  constructor(
    initial: { entries: UserStateEntry[]; pending: string[] },
    /** a value changed: tell the windows (except the one that wrote it) */
    private notify: (e: UserStateEntry, exceptWebContents?: number) => void,
    private onDirty: () => void
  ) {
    for (const e of initial.entries) this.entries.set(e.key, e)
    for (const k of initial.pending) if (this.entries.has(k)) this.pending.add(k)
  }

  all(): UserStateEntry[] {
    return [...this.entries.values()]
  }

  pendingKeys(): string[] {
    return [...this.pending]
  }

  attach(client: TastyDeskClient) {
    for (const off of this.offs) off()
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
    this.inflight.clear()
  }

  /** A window changed a value. */
  set(key: string, value: unknown, fromWebContents?: number) {
    const prev = this.entries.get(key)
    const e: UserStateEntry = value === null ? { key, value: null, rev: prev?.rev ?? 0, updatedAt: new Date().toISOString(), deleted: true } : { key, value, rev: prev?.rev ?? 0, updatedAt: new Date().toISOString() }
    if (e.deleted) this.entries.delete(key)
    else this.entries.set(key, e)
    this.notify(e, fromWebContents)
    this.pending.add(key)
    this.onDirty()
    this.push(key)
  }

  /** From the server: another device (or our other connection) wrote it. */
  private apply(e: UserStateEntry) {
    // Our own unsent write is newer than anything the server has.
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
      const { entries } = await c.call('state.get', {})
      if (this.client !== c) return
      const seen = new Set<string>()
      for (const e of entries) {
        seen.add(e.key)
        this.apply(e)
      }
      // Deleted on the server while we were away (and not touched here since).
      for (const [k, e] of this.entries) if (!seen.has(k) && !this.pending.has(k) && e.rev > 0) this.apply({ ...e, value: null, deleted: true, rev: e.rev + 1 })
      for (const k of this.pending) this.push(k)
    } catch (e) {
      console.warn('[state] resync failed:', (e as Error).message)
    }
  }

  private push(key: string) {
    const c = this.client
    if (!c || c.state !== 'ready') return
    const seq = (this.inflight.get(key) ?? 0) + 1
    this.inflight.set(key, seq)
    const cur = this.entries.get(key)
    const req = cur ? c.call('state.set', { key, value: cur.value }) : c.call('state.delete', { key })
    req.then(
      (res) => {
        // A newer local write for this key is on its way; keep it pending.
        if (this.client !== c || this.inflight.get(key) !== seq) return
        this.inflight.delete(key)
        this.pending.delete(key)
        const now = this.entries.get(key)
        if (now && !res.deleted) this.entries.set(key, { ...now, rev: res.rev, updatedAt: res.updatedAt, deviceId: res.deviceId })
        this.onDirty()
      },
      (err: Error) => {
        if (this.client === c && this.inflight.get(key) === seq) this.inflight.delete(key)
        console.warn(`[state] could not save ${key}: ${err.message}`)
      }
    )
  }
}

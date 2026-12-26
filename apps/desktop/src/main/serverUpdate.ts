import type { ServerUpdate, TastyDeskClient } from '@tasty-desk/protocol'
import type { ServerHalf } from '@shared/update'

type Client = Pick<TastyDeskClient, 'state' | 'features' | 'server' | 'device' | 'on' | 'call'>

/** The server answers again after two minutes at most, and this app's next try can be most of a minute later. */
const AWAY_MS = 4 * 60_000

/**
 * What the paired server says about its own update, and the press of the
 * button for it. The server finds, checks and installs the release itself:
 * this asks for it, and follows it through the restart.
 */
export class ServerUpdateSync {
  private client: Client | null = null
  private offs: (() => void)[] = []
  private update: ServerUpdate | undefined
  private error: string | undefined
  private lookFailed: string | undefined
  /** the update asked for here: `before` is the `last.at` from before it, `heard` that the server answered since */
  private asked: { before?: number; heard: boolean; done(ok: boolean): void } | undefined
  /** runs while the server restarts for an update, `awayMs` at most */
  private away: NodeJS.Timeout | undefined
  private shown = ''

  constructor(private opts: { notify(): void; awayMs?: number; retryMs?: number }) {}

  /** It restarts for an update, or is about to: nothing is sent to it. */
  get restarting(): boolean {
    return !!this.away
  }

  view(): ServerHalf {
    const c = this.client
    const connected = c?.state === 'ready'
    return {
      connected,
      version: (connected ? c.server?.version : undefined) ?? this.update?.version,
      able: connected && c.features.includes('server.update'),
      reads: this.reads(c),
      may: this.reads(c) && !!c.device?.permissions.includes('trade'),
      update: this.update,
      restarting: this.restarting,
      busy: !!this.asked,
      error: this.error,
      lookFailed: this.lookFailed
    }
  }

  /** Without it the server says nothing of its updates. */
  private reads(c: Client | null): c is Client {
    return c?.state === 'ready' && !!c.device?.permissions.includes('read')
  }

  attach(c: Client) {
    this.detach()
    this.client = c
    this.offs = [c.on('ready', () => void this.read(c)), c.on('state', () => this.moved()), c.on('device', () => this.changed()), c.on('serverUpdate', (u) => this.take(u))]
    if (c.state === 'ready') void this.read(c)
  }

  detach() {
    for (const off of this.offs) off()
    this.offs = []
    this.client = null
    this.changed()
  }

  /** Another server has its own. */
  reset() {
    this.back()
    this.update = this.lookFailed = undefined
    this.end(false)
    this.changed()
  }

  /** Has the server look for a newer release now, if it can. */
  async check(): Promise<void> {
    const c = this.client
    if (!this.reads(c) || !c.features.includes('server.update')) return
    this.lookFailed = undefined
    this.changed()
    try {
      const u = await c.call('server.checkUpdate')
      if (c === this.client) this.take(u)
    } catch (e) {
      console.warn('[server update] not looked:', (e as Error).message)
      if (c !== this.client || c.state !== 'ready') return
      this.lookFailed = (e as Error).message
      this.changed()
    }
  }

  /** Has the server update now. True once that is done, or there was nothing to do. */
  press(): Promise<boolean> {
    const c = this.client
    if (this.asked || c?.state !== 'ready') return Promise.resolve(false)
    return new Promise((done) => {
      this.error = this.lookFailed = undefined
      this.asked = { before: this.update?.last?.at, heard: false, done }
      this.changed()
      c.call('server.update').then(
        (u) => this.take(u, true),
        // without a connection it may be under way: the server says so once it is back
        (e: Error) => c === this.client && c.state === 'ready' && this.end(false, e.message)
      )
    })
  }

  private async read(c: Client) {
    if (c !== this.client || c.state !== 'ready') return
    if (!this.reads(c) || !c.features.includes('server.update')) {
      this.back()
      this.update = this.lookFailed = undefined
      this.end(false)
      return this.changed()
    }
    try {
      const u = await c.call('server.updateStatus')
      if (c !== this.client) return
      const { asked } = this
      this.take(u, true)
      // back from the update asked for here: it would look again only in a minute
      if (asked && u.state === 'unknown') void this.check()
    } catch (e) {
      console.warn('[server update] not read:', (e as Error).message)
      setTimeout(() => void this.read(c), this.opts.retryMs ?? 5000)
    }
  }

  /** `heard`: said since the press, unlike an event that was on its way */
  private take(u: ServerUpdate, heard = false) {
    this.update = u
    this.error = this.lookFailed = undefined
    if (u.state === 'installing') this.leave()
    else this.back()
    const { asked } = this
    if (asked) {
      asked.heard ||= heard
      if (u.last && u.last.at !== asked.before) this.end(u.last.result === 'updated')
      else if (asked.heard && u.state === 'current') this.end(true)
      else if (asked.heard && u.state === 'failed') this.end(false)
      // it gave up waiting, or did not take the request
      else if (asked.heard && !u.requested && u.state !== 'installing') this.end(false, u.reason ?? u.cannot ?? 'The server did not start the update.')
    }
    this.changed()
  }

  private moved() {
    // it can go before it says that it installs
    if (this.client?.state !== 'ready' && this.asked) this.leave()
    this.changed()
  }

  private leave() {
    this.away ??= setTimeout(() => {
      this.away = undefined
      this.end(false, 'The server has not come back.')
      this.changed()
    }, this.opts.awayMs ?? AWAY_MS)
  }

  private back() {
    clearTimeout(this.away)
    this.away = undefined
  }

  private end(ok: boolean, error?: string) {
    if (!this.asked) return
    this.error = error
    this.asked.done(ok)
    this.asked = undefined
    this.changed()
  }

  private changed() {
    const json = JSON.stringify(this.view())
    if (json === this.shown) return
    this.shown = json
    this.opts.notify()
  }
}

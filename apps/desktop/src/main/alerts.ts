import { ERR, type RpcError, type TastyDeskClient } from '@tasty-desk/protocol'
import type { AlertsView } from '@shared/alerts'
import type { PriceAlert } from '@shared/types'

type Client = Pick<TastyDeskClient, 'state' | 'features' | 'on' | 'call'>

/**
 * The desktop's copy of the server's price alerts. The server watches the
 * prices and decides what is reached; this only shows it and passes changes on.
 * Read on every connect, kept current by the server's `alerts` event. Offline
 * the last list stays, to be read.
 */
export class AlertSync {
  private alerts: PriceAlert[] = []
  private client: Client | null = null
  private offs: (() => void)[] = []
  private last = ''

  constructor(
    private opts: {
      notify(v: AlertsView): void
      /** the list as the server has it now, each time it says so */
      heard(alerts: PriceAlert[]): void
      retryMs?: number
    }
  ) {
    this.last = JSON.stringify(this.view())
  }

  view(): AlertsView {
    return { alerts: this.alerts, locked: this.locked() }
  }

  attach(c: Client) {
    this.detach()
    this.client = c
    this.offs = [c.on('ready', () => void this.read(c)), c.on('state', () => this.changed()), c.on('alerts', (l) => this.take(l.alerts))]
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
    this.alerts = []
    this.changed()
  }

  add(p: Pick<PriceAlert, 'symbol' | 'instrumentType' | 'streamerSymbol' | 'price'>): Promise<PriceAlert> {
    return this.ask((c) => c.call('alerts.add', p))
  }

  move(id: string, price: number): Promise<PriceAlert> {
    return this.ask((c) => c.call('alerts.move', { id, price }))
  }

  async remove(ids: string[]): Promise<void> {
    await this.ask((c) => c.call('alerts.remove', { ids }))
  }

  /** The list itself changes by the server's event. */
  private async ask<T>(call: (c: Client) => Promise<T>): Promise<T> {
    const c = this.client
    const locked = this.locked()
    if (!c || locked) throw new Error(locked)
    try {
      return await call(c)
    } catch (e) {
      const { code } = e as RpcError
      if (code !== ERR.connectionLost && code !== ERR.timeout) throw e
      // It may have been done: the list as read next says so.
      if (c.state === 'ready') void this.read(c)
      throw new Error('The server did not answer. Check the list: this change may not be saved.')
    }
  }

  private locked(): string | undefined {
    if (this.client?.state !== 'ready') return 'Offline. Your server watches these while it runs. They can be changed once it is connected.'
    if (!this.client.features.includes('alerts')) return 'This server has no price alerts. Update it to use them.'
    return undefined
  }

  private take(alerts: PriceAlert[]) {
    this.alerts = alerts
    this.opts.heard(alerts)
    this.changed()
  }

  private changed() {
    const v = this.view()
    const json = JSON.stringify(v)
    if (json === this.last) return
    this.last = json
    this.opts.notify(v)
  }

  private async read(c: Client) {
    if (c !== this.client || c.state !== 'ready' || !c.features.includes('alerts')) return
    try {
      const { alerts } = await c.call('alerts.list')
      if (c === this.client) this.take(alerts)
    } catch (e) {
      console.warn('[alerts] not read:', (e as Error).message)
      setTimeout(() => void this.read(c), this.opts.retryMs ?? 5000)
    }
  }
}

// What the bar says of the connection, the quotes and read-only. Nothing while all is well.
import { conn, type Conn } from './conn'
import { createStore } from './store'

export interface ConnWords {
  /** in place of the day's change */
  trouble?: string
  /** shorter ways to say it, where a sign for it stands beside */
  short?: string[]
  /** something is on its way */
  busy?: true
  /** in place of Trade: nothing can even be reviewed here, or the server takes no orders */
  readOnly?: true
}

const time = (at: number) => new Date(at).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })

/** `since`: when the connection was last there, if it was since the app opened. */
export function connWords(c: Pick<Conn, 'state' | 'status'> & Partial<Pick<Conn, 'device'>>, since?: number): ConnWords {
  const readOnly = c.status?.readOnly || (c.device && !c.device.permissions.includes('preview')) ? { readOnly: true as const } : {}
  if (c.state === 'ready') return c.status?.marketData === 'connected' ? readOnly : { ...readOnly, trouble: 'No quotes', short: ['Stale'] }
  if (c.state === 'failed') return { ...readOnly, trouble: 'Refused by the server', short: ['Refused', ''] }
  if (c.state === 'connecting' || c.state === 'authenticating') return { ...readOnly, trouble: 'Connecting', short: [''], busy: true }
  return since ? { ...readOnly, trouble: `Offline since ${time(since)}`, short: [`Offline ${time(since)}`, time(since), ''] } : { ...readOnly, trouble: 'Offline', short: [''] }
}

/** When the server was last there, since the app opened. */
export const lastReady = createStore<number | undefined>(undefined)
let was = conn.get().state
conn.subscribe(() => {
  const now = conn.get().state
  if (now === 'ready' || was === 'ready') lastReady.set(Date.now())
  was = now
})

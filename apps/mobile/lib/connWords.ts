// What the bar says of the connection, the quotes and read-only. Nothing while all is well.
import { conn, type Conn } from './conn'
import { createStore } from './store'

export interface ConnWords {
  /** in place of the day's change */
  trouble?: string
  /** something is on its way */
  busy?: true
  /** in place of Trade */
  readOnly?: true
}

const time = (at: number) => new Date(at).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })

/** `since`: when the connection was last there, if it was since the app opened. */
export function connWords(c: Pick<Conn, 'state' | 'status'>, since?: number): ConnWords {
  const readOnly = c.status?.readOnly ? { readOnly: true as const } : {}
  if (c.state === 'ready') return c.status?.marketData === 'connected' ? readOnly : { ...readOnly, trouble: 'No quotes' }
  if (c.state === 'failed') return { ...readOnly, trouble: 'Refused by the server' }
  if (c.state === 'connecting' || c.state === 'authenticating') return { ...readOnly, trouble: 'Connecting', busy: true }
  return { ...readOnly, trouble: since ? `Offline since ${time(since)}` : 'Offline' }
}

/** When the server was last there, since the app opened. */
export const lastReady = createStore<number | undefined>(undefined)
let was = conn.get().state
conn.subscribe(() => {
  const now = conn.get().state
  if (now === 'ready' || was === 'ready') lastReady.set(Date.now())
  was = now
})

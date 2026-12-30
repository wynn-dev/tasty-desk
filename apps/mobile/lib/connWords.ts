// What the bar says of the connection, the quotes and read-only. Nothing while all is well.
import { conn, type Conn } from './conn'
import { orderPermissions } from './permissions'
import { createStore } from './store'

export interface ConnWords {
  /** in place of the day's change */
  trouble?: string
  /** shorter ways to say it, where a sign for it stands beside */
  short?: string[]
  /** something is on its way */
  busy?: true
  /** The bar and chart do not offer a new ticket. Cancels have their own review. */
  noTicket?: true
  /** A ticket can be reviewed here but cannot be sent. */
  review?: true
  access?: 'Read only' | 'Can cancel' | 'Can approve' | 'Cancel & approve' | 'Change or cancel' | 'Key needed' | 'Unavailable'
}

type Connection = Pick<Conn, 'state' | 'status' | 'device' | 'tradeKey'>

function orderBar({ status, device, tradeKey }: Connection): ConnWords {
  if (status?.readOnly) return { noTicket: true, access: 'Read only' }
  if (!device) return {}
  const may = orderPermissions(device.permissions)
  const unavailable = status && (!status.hasCredentials || status.api !== 'connected')
  if (may.preview) {
    if (may.place) return {}
    return { review: true, access: may.change && !unavailable && tradeKey === 'ready' ? 'Change or cancel' : undefined }
  }
  if (!may.cancel && !may.approveTrade) return { noTicket: true, access: 'Read only' }
  if (unavailable) return { noTicket: true, access: 'Unavailable' }
  if (tradeKey !== 'ready') return { noTicket: true, access: 'Key needed' }
  return { noTicket: true, access: !may.cancel ? 'Can approve' : may.approveTrade ? 'Cancel & approve' : 'Can cancel' }
}

const time = (at: number) => new Date(at).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })

/** `since`: when the connection was last there, if it was since the app opened. */
export function connWords(c: Connection, since?: number): ConnWords {
  if (c.state === 'ready') {
    const orders = orderBar(c)
    return c.status?.marketData === 'connected' ? orders : { ...orders, trouble: 'No quotes', short: ['Stale'] }
  }
  // Both the permissions and the server switch can have changed since we last heard.
  if (c.state === 'failed') return { noTicket: true, trouble: 'Refused by the server', short: ['Refused', ''] }
  if (c.state === 'connecting' || c.state === 'authenticating') return { noTicket: true, trouble: 'Connecting', short: [''], busy: true }
  return since ? { noTicket: true, trouble: `Offline since ${time(since)}`, short: [`Offline ${time(since)}`, time(since), ''] } : { noTicket: true, trouble: 'Offline', short: [''] }
}

/** When the server was last there, since the app opened. */
export const lastReady = createStore<number | undefined>(undefined)
let was = conn.get().state
conn.subscribe(() => {
  const now = conn.get().state
  if (now === 'ready' || was === 'ready') lastReady.set(Date.now())
  was = now
})

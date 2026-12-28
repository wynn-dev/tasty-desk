// What this device may do right now, and why not. The server enforces all of
// it again; this is so the UI can say clearly why a control is disabled.
import type { Conn } from './conn'

export interface Gate {
  canPreview: boolean
  canTrade: boolean
  canModify: boolean
  /** why trading is off (shown on the ticket and the order lines) */
  reason?: string
  /** why a working order cannot be changed or cancelled here */
  modifyReason?: string
  /** why preview is off */
  previewReason?: string
}

export const TRADE_KEY_SETUP = 'Sending requires a trade key. Set it up in Settings › This iPhone › Trade key.'

/** Why this phone cannot sign orders (undefined when it can). */
export function tradeKeyReason(c: Conn): string | undefined {
  switch (c.tradeKey) {
    case 'ready':
      return undefined
    case 'setup':
      return TRADE_KEY_SETUP
    case 'reset':
      return `The trade key on this phone changed (biometrics re-enrolled). On the server: tdsrv devices trade-key-reset ${c.device?.id ?? c.pairing?.deviceId ?? '<device-id>'}`
    case 'oldServer':
      return 'This server is too old to check the trade key. Update tdsrv to trade from the iPhone.'
    case 'unsupported':
      return 'Trading needs the iPhone app with a Secure Enclave key.'
    case 'unknown':
      return 'Checking the trade key…'
  }
}

/** The simulator keeps devices of its own: without the flag, `tdsrv` looks for this one on the server that is configured. */
const grant = (c: Conn, permissions: string) =>
  `On the server: tdsrv devices grant ${c.device?.id ?? c.pairing?.deviceId ?? '<device-id>'} ${permissions}${c.status?.env === 'mock' ? ' --simulator' : ''}`

export function tradeGate(c: Conn): Gate {
  const perms = c.device?.permissions ?? []
  const no = (reason: string, previewReason?: string): Gate => ({ canPreview: !previewReason, canTrade: false, canModify: false, reason, modifyReason: reason, previewReason })
  if (!c.pairing) return no('Pair with your Tasty Desk server first', 'Not paired')
  if (c.state !== 'ready') return no('Offline. Orders need a live connection to the server.', 'Offline')
  const st = c.status
  if (st && (!st.hasCredentials || st.api !== 'connected')) return no('The server is not logged in to tastytrade (tdsrv login).', 'The server is not logged in to tastytrade')
  const previewReason = perms.includes('preview') ? undefined : `This device cannot preview orders. ${grant(c, 'preview')}`
  if (st?.readOnly)
    return no(
      st.readOnlyLocked
        ? 'Read-only is locked on the server (config or --read-only). Review still works.'
        : 'Read-only is on. An admin device can turn it off in Settings. Review still works.',
      previewReason
    )
  const keyReason = tradeKeyReason(c)
  const canTrade = perms.includes('trade') && !keyReason
  const canModify = perms.includes('modify') && !keyReason
  // both named: an older server's `grant trade` does not bring `modify`
  const reason = keyReason ?? (perms.includes('trade') ? undefined : `This device cannot trade. ${grant(c, perms.includes('modify') ? 'trade' : 'trade modify')}`)
  const modifyReason = keyReason ?? (perms.includes('modify') ? undefined : `This device cannot change or cancel orders: it does not have the "modify" permission. ${grant(c, 'modify')}`)
  return { canPreview: !previewReason, canTrade, canModify, reason, modifyReason, previewReason }
}

// What this device may do right now, and why not. The server enforces all of
// it again; this is so the UI can say clearly why a control is disabled.
import type { Conn } from './conn'

export interface Gate {
  canPreview: boolean
  canTrade: boolean
  canModify: boolean
  /** why trading is off (shown on the ticket and the order lines) */
  reason?: string
  /** why preview is off */
  previewReason?: string
}

export function tradeGate(c: Conn): Gate {
  const perms = c.device?.permissions ?? []
  const id = c.device?.id ?? c.pairing?.deviceId ?? '<device-id>'
  const no = (reason: string, previewReason?: string): Gate => ({ canPreview: !previewReason, canTrade: false, canModify: false, reason, previewReason })
  if (!c.pairing) return no('Pair with your Tasty Desk server first', 'Not paired')
  if (c.state !== 'ready') return no('Offline. Orders need a live connection to the server.', 'Offline')
  const st = c.status
  if (st && (!st.hasCredentials || st.api !== 'connected')) return no('The server is not logged in to tastytrade (tdsrv login).', 'The server is not logged in to tastytrade')
  const previewReason = perms.includes('preview') ? undefined : `This device cannot preview orders. On the server: tdsrv devices grant ${id} preview`
  if (st?.readOnly)
    return no(
      st.readOnlyLocked
        ? 'Read-only is locked on the server (config or --read-only). Review still works.'
        : 'Read-only is on. An admin device can turn it off in Settings. Review still works.',
      previewReason
    )
  const keyReason =
    c.tradeKey === 'setup'
      ? 'Turn on Face ID / Touch ID order confirmation in Settings › Trading.'
      : c.tradeKey === 'reset'
        ? `The trade key on this phone changed (biometrics re-enrolled). On the server: tdsrv devices trade-key-reset ${id}`
        : c.tradeKey === 'unsupported'
          ? 'Trading needs the iPhone app with a Secure Enclave key.'
          : c.tradeKey === 'unknown'
            ? 'Checking the trade key…'
            : undefined
  const canTrade = perms.includes('trade') && !keyReason
  const canModify = perms.includes('modify') && !keyReason
  const reason = keyReason ?? (perms.includes('trade') ? undefined : `This device cannot trade. On the server: tdsrv devices grant ${id} trade`)
  return { canPreview: !previewReason, canTrade, canModify, reason, previewReason }
}

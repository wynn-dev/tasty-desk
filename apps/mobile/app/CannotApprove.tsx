// On an agent's request that this phone cannot approve: why, said before any
// choice, and what can be done about it here.
import { plainWords } from '@tasty-desk/core/orderWords'
import { useState } from 'react'
import { setAside } from '../lib/approvals'
import { conn, setUpTradeKey } from '../lib/conn'
import { biometry } from '../lib/device'
import { haptic } from '../lib/haptics'
import { useStore } from '../lib/store'
import { pt } from '../lib/textScale'

export function CannotApprove({ id, why }: { id: string; why: string }) {
  const setup = useStore(conn, (c) => c.tradeKey === 'setup')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const bio = biometry()
  const turnOn = async () => {
    setBusy(true)
    setError(null)
    try {
      await setUpTradeKey()
      haptic.success()
    } catch (e) {
      haptic.error()
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="col" style={{ gap: 8, padding: 12, border: '1px solid var(--accent)', borderRadius: 3 }} data-testid="approval-cannot">
      <span className="strong accent">This iPhone cannot approve requests</span>
      <span style={{ fontSize: pt(12.5) }}>{why}</span>
      <span className="muted" style={{ fontSize: pt(12) }}>
        Leave it to approve it on another device. Only Reject turns it down.
      </span>
      {error ? <span className="down" style={{ fontSize: pt(12) }}>{plainWords(error)}</span> : null}
      <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
        {setup && bio.available ? (
          <button type="button" className="btn" disabled={busy} onClick={() => void turnOn()} data-testid="approval-setup">
            Turn on the trade key
          </button>
        ) : null}
        <button type="button" className="btn" disabled={busy} onClick={() => setAside(id)} data-testid="approval-leave">
          Leave it waiting
        </button>
      </div>
    </div>
  )
}

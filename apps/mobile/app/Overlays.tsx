// The lock cover (Face ID / Touch ID, never a password) and the agent
// approval sheet (pushed by the server; approve is signed with the trade key).
import * as UI from 'one/ui'
import { useEffect, useState } from 'react'
import { approvals } from '../lib/data'
import { biometry } from '../lib/device'
import { haptic } from '../lib/haptics'
import { lock, unlock } from '../lib/lock'
import { answerApproval } from '../lib/orders'
import { useStore } from '../lib/store'
import { EnvTag } from './bits'

export function LockCover() {
  const s = useStore(lock)
  const bio = biometry()
  useEffect(() => {
    if (s.locked && !s.prompting) void unlock()
    // prompt once when the cover appears
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [s.locked])
  if (!s.locked) return null
  return (
    <div className="cover" data-testid="lock-cover" style={{ zIndex: 50 }}>
      <span className="brandMark">Tasty Desk</span>
      <span className="muted" style={{ fontSize: 12 }}>
        Locked
      </span>
      <button type="button" className="btn btnPrimary" style={{ height: 48, minWidth: 220 }} disabled={s.prompting} onClick={() => void unlock()} data-testid="unlock">
        {s.prompting ? `${bio.name}…` : `Unlock with ${bio.name}`}
      </button>
      {s.message ? <span className="down" style={{ fontSize: 12 }}>{s.message}</span> : null}
    </div>
  )
}

export function ApprovalSheet() {
  const list = useStore(approvals)
  const locked = useStore(lock, (s) => s.locked)
  const a = list[0]
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    setError(null)
    setBusy(false)
    if (a) haptic.warn()
  }, [a?.id])
  useEffect(() => {
    if (!a) return
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [a])
  if (!a || locked) return null
  const left = Math.max(0, Math.round((a.expiresAt - now) / 1000))
  const respond = async (approved: boolean) => {
    setBusy(true)
    setError(null)
    try {
      await answerApproval(a.id, approved, a.title)
      if (approved) haptic.success()
      approvals.set((l) => l.filter((x) => x.id !== a.id))
    } catch (e) {
      setError((e as Error).message)
      setBusy(false)
    }
  }
  return (
    <UI.Sheet.Root open onOpenChange={(o) => !o && !busy && void respond(false)} snapPoints={[0.6]}>
      <UI.Sheet.Viewport>
        <UI.Sheet.Popup>
          <div className="td sheetBody" style={{ padding: 16, gap: 12 }} data-testid="approval-sheet">
            <div className="row" style={{ gap: 8 }}>
              <UI.Sheet.Title>
                <span className="lbl accent">Agent request</span>
              </UI.Sheet.Title>
              <EnvTag env={a.env === 'LIVE' ? 'production' : a.env === 'SANDBOX' ? 'sandbox' : 'mock'} />
              <span className="grow" />
              <span className="muted" style={{ fontSize: 12 }}>
                {left}s
              </span>
            </div>
            <span className="strong" style={{ fontSize: 17 }}>
              {a.title}
            </span>
            <div className="col" style={{ gap: 4 }}>
              {a.lines.map((l, i) => (
                <span key={i} className="mono">
                  {l}
                </span>
              ))}
            </div>
            {list.length > 1 ? <span className="muted">+{list.length - 1} more waiting</span> : null}
            {error ? <span className="down">{error}</span> : null}
            <div className="row" style={{ gap: 10 }}>
              <button type="button" className="btn btnDanger" style={{ flex: 1, height: 48 }} disabled={busy} onClick={() => void respond(false)} data-testid="approval-reject">
                Reject
              </button>
              <button type="button" className="btn btnPrimary" style={{ flex: 2, height: 48 }} disabled={busy || left === 0} onClick={() => void respond(true)} data-testid="approval-approve">
                Approve · {biometry().name}
              </button>
            </div>
          </div>
        </UI.Sheet.Popup>
      </UI.Sheet.Viewport>
    </UI.Sheet.Root>
  )
}

import { useEffect, useRef, useState } from 'react'
import { cancelGroups, cancelLabel, neverSent, type CancelItem, type CancelTarget } from '@shared/cancels'
import type { CancelPlan } from '@shared/ipc'
import { tasty } from '../api'
import { ENV_NAME } from '../orders'
import { putIntent } from '../store/app'
import { cleanError } from './common'
import { Confirm } from './Confirm'

/**
 * Every cancel is confirmed here, on the server's own list of the orders it
 * ends. Confirming sends that reviewed list: if its orders changed, the server
 * sends nothing, and the dialog shows them as they are now and asks again.
 * `onDone` gets, as it closes, what was sent and what could not be.
 */
export function CancelDialog({ targets, onDone, onClose }: { targets: CancelTarget[]; onDone: (r: CancelItem[]) => void; onClose: () => void }) {
  /** what is still to be cancelled; a new list is a new review */
  const [asked, setAsked] = useState(targets)
  const [plan, setPlan] = useState<CancelPlan | null>(null)
  const [errs, setErrs] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  const sent = useRef(false)
  const done = useRef<CancelItem[]>([])
  useEffect(() => {
    let live = true
    tasty.planCancels(asked).then(
      (p) => live && setPlan(p),
      (e) => live && setErrs((before) => [...before, cleanError(e)])
    )
    return () => {
      live = false
    }
  }, [asked])

  const close = () => {
    if (done.current.length) onDone(done.current)
    onClose()
  }
  const confirm = async () => {
    if (!plan || sent.current) return
    sent.current = true
    setBusy(true)
    let again = asked
    let why: string[]
    try {
      const items = await tasty.cancelOrders(plan.id)
      for (const r of items) if (r.intent) putIntent(r.intent)
      const unsent = items.filter((r) => r.intent && (r.error || neverSent(r.intent)))
      done.current.push(...items.filter((r) => !unsent.includes(r)))
      if (!unsent.length) return close()
      again = unsent.map((r) => r.target)
      why = unsent.map((r) => r.error ?? r.intent?.error ?? `Cancel ${r.intent?.outcome}`)
    } catch (e) {
      // Refused as a whole (locked, Touch ID declined): nothing was sent.
      why = [cleanError(e)]
    }
    setErrs([...new Set(why)])
    setPlan(null)
    setAsked([...again])
    sent.current = false
    setBusy(false)
  }

  const reviewed = plan?.items.flatMap((r) => r.intent ?? []) ?? []
  const groups = cancelGroups(reviewed)
  const what = targets.length === 1 && targets[0].orderId ? 'order' : 'orders'
  return (
    <Confirm
      title={what === 'order' ? 'Cancel this order?' : 'Cancel these orders?'}
      confirmLabel={`Cancel ${what}`}
      danger
      busy={!reviewed.length}
      sending={busy}
      terms={JSON.stringify(groups)}
      onConfirm={() => void confirm()}
      onCancel={close}
    >
      <div className="cancel-list">
        {groups.map((g) => (
          <div key={g.title}>
            <b>{g.title}</b> · {ENV_NAME[reviewed[0].env] ?? reviewed[0].env}
            {g.lines.map((l, n) => (
              <div key={n}>{l}</div>
            ))}
          </div>
        ))}
        {!plan && !errs.length && <div className="muted">Asking the server which orders this ends…</div>}
      </div>
      {plan?.items.filter((r) => !r.intent).map((r) => (
        <div key={cancelLabel(r)} className="error-box">
          {cancelLabel(r)} can't be cancelled: {r.error}
        </div>
      ))}
      {errs.map((e) => (
        <div key={e} className="error-box">
          {e}
        </div>
      ))}
      {reviewed[0]?.env === 'production' && <p className="warn-box">Live account: this goes to the exchange.</p>}
    </Confirm>
  )
}

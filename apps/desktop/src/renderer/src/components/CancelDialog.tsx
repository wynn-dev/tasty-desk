import { useEffect, useRef, useState } from 'react'
import type { CancelTarget } from '@shared/cancels'
import type { CancelJobResult, CancelPlan } from '@shared/ipc'
import { tasty } from '../api'
import { putIntent } from '../store/app'
import { cleanError } from './common'
import { Confirm } from './Confirm'

/**
 * Confirms a batch of cancels. The list comes from main, made from the exact
 * orders and accounts; confirming sends that list's id, so what is cancelled
 * is what was shown. It asks also when Touch ID will not (once per unlock).
 */
export function CancelDialog({ targets, onDone, onClose }: { targets: CancelTarget[]; onDone: (r: CancelJobResult[]) => void; onClose: () => void }) {
  const [plan, setPlan] = useState<CancelPlan | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const sent = useRef(false)
  useEffect(() => {
    let live = true
    tasty.planCancels(targets).then(
      (p) => live && setPlan(p),
      (e) => live && setErr(cleanError(e))
    )
    return () => {
      live = false
    }
  }, [targets])

  const confirm = async () => {
    if (!plan || sent.current) return
    sent.current = true
    setBusy(true)
    try {
      const results = await tasty.cancelOrders(plan.id)
      for (const r of results) if (r.intent) putIntent(r.intent)
      onDone(results)
      onClose()
    } catch (e) {
      // Refused as a whole (locked, Touch ID declined): nothing was sent.
      setErr(cleanError(e))
      setBusy(false)
    }
  }

  return (
    <Confirm title="Cancel these orders?" confirmLabel="Cancel orders" danger busy={busy || !plan || !!err} onConfirm={() => void confirm()} onCancel={() => !busy && onClose()}>
      <div className="cancel-list">
        {plan?.groups.map((g) => (
          <div key={g.title}>
            <b>{g.title}</b>
            {g.lines.map((l) => (
              <div key={l}>{l}</div>
            ))}
          </div>
        ))}
      </div>
      {err && <div className="error-box">{err}</div>}
    </Confirm>
  )
}

import { useEffect, useRef, useState } from 'react'
import { cancelGroups, cancelLabel, notCancelled, type CancelItem, type CancelTarget } from '@shared/cancels'
import type { CancelPlan } from '@shared/ipc'
import { resultVerdict } from '@shared/results'
import { tasty } from '../api'
import { ENV_NAME } from '../orders'
import { putIntent, useHold, useIntents, useOffline, useStop } from '../store/app'
import { cleanError } from './common'
import { Confirm } from './Confirm'

/**
 * Every cancel is confirmed here, on the server's own list of the orders it
 * ends. Confirming sends that reviewed list: if its orders changed, the server
 * sends nothing, and the dialog shows them as they are now and asks again,
 * below what the others came to. Once it closes, that is in the app's results.
 */
export function CancelDialog({ targets, onClose }: { targets: CancelTarget[]; onClose: () => void }) {
  /** what is still to be cancelled; a new list is a new review */
  const [asked, setAsked] = useState(targets)
  const [plan, setPlan] = useState<CancelPlan | null>(null)
  const [errs, setErrs] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  const sent = useRef(false)
  /** what the earlier lists came to: over, and not part of what is asked now */
  const [done, setDone] = useState<CancelItem[]>([])
  const intents = useIntents()
  /** every cancel this dialog asked about: it says itself what came of them */
  const [mine, setMine] = useState<string[]>([])
  useHold(mine)
  useEffect(() => {
    let live = true
    tasty.planCancels(asked).then(
      (p) => {
        if (!live) return
        setMine((ids) => [...ids, ...p.items.flatMap((r) => r.intent?.id ?? [])])
        setPlan(p)
      },
      (e) => live && setErrs((before) => [...before, cleanError(e)])
    )
    return () => {
      live = false
    }
  }, [asked])

  const confirm = async () => {
    if (!plan || sent.current) return
    sent.current = true
    setBusy(true)
    let again = asked
    let over = done
    let why: CancelItem[]
    try {
      const items = await tasty.cancelOrders(plan.id)
      for (const r of items) if (r.intent) putIntent(r.intent)
      why = items.filter(notCancelled)
      if (!why.length) return onClose()
      again = why.map((r) => r.target)
      over = [...done, ...items.filter((r) => !notCancelled(r))]
    } catch (e) {
      // Refused as a whole (locked, Touch ID declined): none of these was sent.
      why = plan.items.filter((r) => r.intent).map((r) => ({ ...r, error: cleanError(e) }))
    }
    void tasty.dismissResults(why.map((r) => r.intent!.id)).catch(() => {})
    setDone(over)
    // Which orders a reason is about, unless it is one for everything that was asked.
    const reasons = new Map<string, string[]>()
    for (const r of why) {
      const text = r.error ?? r.intent?.error ?? `Cancel ${r.intent?.outcome}`
      reasons.set(text, [...(reasons.get(text) ?? []), cancelLabel({ target: r.target })])
    }
    setErrs([...reasons].map(([text, names]) => (over.length || reasons.size > 1 ? `${names.join(', ')}: ${text}` : text)))
    setPlan(null)
    setAsked([...again])
    sent.current = false
    setBusy(false)
  }

  const reviewed = plan?.items.flatMap((r) => r.intent ?? []) ?? []
  const groups = cancelGroups(reviewed)
  const offline = useOffline()
  const stop = useStop(reviewed.map((i) => i.id))
  const what = asked.length === 1 && asked[0].orderId ? 'order' : 'orders'
  return (
    <Confirm
      title={done.length ? `Cancel the ${what} that ${what === 'order' ? 'remains' : 'remain'}?` : what === 'order' ? 'Cancel this order?' : 'Cancel these orders?'}
      confirmLabel={`Cancel ${what}`}
      keepLabel={done.length ? 'Keep the rest' : undefined}
      danger
      busy={!reviewed.length}
      sending={busy}
      offline={offline}
      onStop={busy ? stop : undefined}
      // of a list, some may be out already
      unsent={reviewed.length > 1 ? 'Not all sent yet…' : undefined}
      terms={JSON.stringify(groups)}
      onConfirm={() => void confirm()}
      onCancel={onClose}
    >
      {done.length > 0 && (
        <div className="cancel-list cancel-done">
          <b>Result so far</b>
          {done.map((r) => {
            const i = r.intent && (intents.get(r.intent.id) ?? r.intent)
            const { kind, text } = resultVerdict({ id: '', at: 0, accountNumber: '', error: r.error }, i)
            return (
              <div key={cancelLabel(r)} className={`result-${kind}`}>
                {cancelLabel(r)} · <span className="verdict">{text}</span>
              </div>
            )
          })}
        </div>
      )}
      <div className="cancel-list">
        {groups.map((g) => (
          <div key={g.title}>
            <b>{done.length > 0 && 'Not cancelled yet: '}{g.title}</b> · {ENV_NAME[reviewed[0].env] ?? reviewed[0].env}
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

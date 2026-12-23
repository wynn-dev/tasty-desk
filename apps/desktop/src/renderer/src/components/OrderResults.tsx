import { useEffect, useState } from 'react'
import { shownVersion } from '@shared/cancels'
import { orderResults, type ResultLine } from '@shared/results'
import { tasty } from '../api'
import { CHECK_FIRST } from '../orders'
import { useHeld, useIntents, useResults } from '../store/app'
import { cleanError } from './common'
import { Confirm } from './Confirm'

const FADE_MS = 4000
/** successes shown at once; the rest are counted */
const MANY = 8

const Line = ({ r }: { r: ResultLine }) => (
  <span>
    <b>{r.accountNumber}</b> {r.asked} · <span className="verdict">{r.text}</span>
  </span>
)

/** Is dismissing it also telling the server to stop counting an order that may still be out there? */
const mayBeOut = (r: ResultLine) => !!r.seen?.some((i) => i.outcome === 'unknown' && i.operation !== 'cancel' && !i.gone)

/**
 * What came of every order, change and cancel sent from this app: the one place
 * for it, on every panel layout. What worked fades; anything else stays until
 * dismissed. One a ticket or a cancel dialog is showing waits until it no longer does.
 */
export function OrderResults() {
  const held = useHeld()
  const all = orderResults(useResults(), useIntents()).filter((r) => !held.some((ids) => ids.some((id) => r.ids.includes(id))))
  const [errs, setErrs] = useState<Record<string, string | undefined>>({})
  /** the unknown one whose Dismiss was pressed */
  const [asking, setAsking] = useState<string>()
  const [, setNow] = useState(0)
  const stay = all.filter((r) => r.kind !== 'ok')
  const ask = stay.find((r) => r.ids[0] === asking && mayBeOut(r))
  const now = Date.now()
  const fresh = all.filter((r) => r.kind === 'ok' && now - r.at < FADE_MS)
  const next = fresh.length ? Math.min(...fresh.map((r) => r.at)) + FADE_MS : undefined
  useEffect(() => {
    if (next === undefined) return
    const t = setTimeout(() => setNow(Date.now()), next - Date.now() + 10)
    return () => clearTimeout(t)
  }, [next])
  const dismiss = (r: ResultLine) => {
    const failed = (why?: string) => setErrs((e) => ({ ...e, [r.ids[0]]: why }))
    failed()
    // Every cancel the line stands for, or an earlier one would bring it back after a restart.
    void (r.seen ? Promise.all(r.seen.map((i) => tasty.acknowledgeIntent(i.id, shownVersion(i), i.outcome))) : tasty.dismissResults(r.ids)).catch((e) => failed(`Dismiss failed: ${cleanError(e)}`))
  }
  return (
    <>
      {stay.length > 0 && (
        <div className="alarm-bar order-results">
          {stay.map((r) => (
            <div key={r.ids[0]} className={`alarm result-${r.kind}`} data-intent={r.ids[0]}>
              <Line r={r} />
              {errs[r.ids[0]] && <span className="down">{errs[r.ids[0]]}</span>}
              <button className="small ghost" onClick={() => (mayBeOut(r) ? setAsking(r.ids[0]) : dismiss(r))}>
                Dismiss{mayBeOut(r) && '…'}
              </button>
            </div>
          ))}
        </div>
      )}
      {ask && (
        <Confirm
          title="Is it certain what became of this order?"
          confirmLabel="I checked, dismiss"
          terms={ask.asked}
          onConfirm={() => {
            setAsking(undefined)
            dismiss(ask)
          }}
          onCancel={() => setAsking(undefined)}
        >
          <div>
            <b>{ask.accountNumber}</b> {ask.asked}
          </div>
          <p className="warn-box">{CHECK_FIRST}</p>
        </Confirm>
      )}
      {fresh.length > 0 && (
        <div className="order-done" role="status">
          {fresh.slice(0, MANY).map((r) => (
            <div key={r.ids[0]}>
              <Line r={r} />
            </div>
          ))}
          {fresh.length > MANY && <div>and {fresh.length - MANY} more</div>}
        </div>
      )}
    </>
  )
}

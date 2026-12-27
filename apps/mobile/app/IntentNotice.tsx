// An order action that needs the owner: being sent, unknown, or a cancel that
// did not simply cancel. Used in Orders and in the cancel sheet. Nothing here
// resends: another cancel is one the server offers, and starts with a review.
import { CHECK_FIRST } from '@tasty-desk/core/orderWords'
import type { OrderIntent } from '@tasty-desk/core/types'
import { useState } from 'react'
import { conn } from '../lib/conn'
import { tradeGate } from '../lib/gate'
import { isOpen, NO_RECORD } from '../lib/intents'
import { tail } from '../lib/orderFlow'
import { acknowledge, hide, letGo, noRecord, recheck } from '../lib/orders'
import { openCancel } from '../lib/orderSheet'
import type { SentAction } from '../lib/sent'
import { useStore } from '../lib/store'
import { pt } from '../lib/textScale'
import { envLabel, plainWords } from '../lib/ticket'
import { IntentOutcome, Summary } from './IntentView'

export function IntentNotice({ intent: i, testID }: { intent: OrderIntent; testID: string }) {
  const c = useStore(conn)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const act = async (fn: (i: OrderIntent) => Promise<void>) => {
    setBusy(true)
    setError(null)
    try {
      await fn(i)
    } catch (e) {
      setError(plainWords((e as Error).message))
    } finally {
      setBusy(false)
    }
  }
  const unknown = i.outcome === 'unknown' && !i.gone
  const again = i.cancelAgain ?? []
  // the server's own rule (`mayTrade`): then hiding it here lets another close go out from every device
  const d = c.device
  const releases = !!i.stillCounts && !i.gone && !!d?.tradeKey && d.permissions.includes('trade') && d.permissions.includes('preview')
  const canHide = i.outcome !== 'pending' && isOpen(i, d?.id)
  return (
    <div className="section" style={{ gap: 6 }} data-testid={testID}>
      <span className="lbl accent">
        {i.operation === 'cancel' ? 'Cancel' : i.operation === 'replace' ? 'Price change' : 'Order'}
        {`, account ${tail(i.accountNumber)}`}
      </span>
      <Summary intent={i} />
      <IntentOutcome intent={i} />
      {unknown && i.operation === 'cancel' && !again.length ? (
        <span className="muted" style={{ fontSize: pt(14) }}>
          If a check shows the order still working, another cancel can be reviewed here.
        </span>
      ) : null}
      {canHide && releases ? (
        <span style={{ fontSize: pt(15) }}>{CHECK_FIRST}</span>
      ) : null}
      <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
        {again.map((x) => (
          <button
            key={x.orderId ?? 'all'}
            type="button"
            className="btn" style={{ minHeight: 44 }}
            disabled={busy || !tradeGate(c).canModify}
            onClick={() => openCancel({ accountNumber: i.accountNumber, orderId: x.orderId, after: i.id })}
            data-testid={`${testID}-again-${x.orderId ?? 'all'}`}
          >
            Cancel {x.orders.map((id) => `#${id}`).join(', ')} again
          </button>
        ))}
        {unknown ? (
          <button type="button" className="btn" style={{ minHeight: 44 }} disabled={busy} onClick={() => void act(recheck)} data-testid={`${testID}-check`}>
            Check now
          </button>
        ) : null}
        {canHide ? (
          // a button of its own for each, so that a tap never ends on the other one
          <button key={releases ? 'dismiss' : 'hide'} type="button" className="btn" style={{ minHeight: 44 }} disabled={busy} onClick={() => void act(releases ? acknowledge : hide)} data-testid={`${testID}-hide`}>
            {releases ? 'I checked, dismiss' : 'Hide on this iPhone'}
          </button>
        ) : null}
      </div>
      {error ? <span className="down">{error}</span> : null}
    </div>
  )
}

/** Sent before the app was closed or left this server, which has not said yet what became of it. This phone knows no more than when it went out. */
export const sentWords = (a: SentAction) => `Order action, sent ${new Date(a.sentAt).toLocaleString()}, ${envLabel(a.env)}`
export function UnansweredOutcome({ sent: a }: { sent: SentAction }) {
  const lost = useStore(noRecord, (l) => l.includes(a.id))
  return (
    <span className={a.notSent ? 'down' : 'accent'} style={{ fontSize: pt(15), fontWeight: 600 }}>
      {a.notSent ? `Never went out: ${plainWords(a.notSent)}` : lost ? NO_RECORD : 'Outcome unknown until the server answers. It is never resent.'}
    </span>
  )
}
export function UnansweredNotice({ sent: a }: { sent: SentAction }) {
  const lost = useStore(noRecord, (l) => l.includes(a.id))
  return (
    <div className="section" style={{ gap: 6 }} data-testid={`sent-${a.id}`}>
      <span className="lbl accent">{sentWords(a)}</span>
      <UnansweredOutcome sent={a} />
      {lost ? (
        <button type="button" className="btn" style={{ minHeight: 44, alignSelf: 'flex-start' }} onClick={() => letGo(a.id)} data-testid={`sent-${a.id}-hide`}>
          Hide on this iPhone
        </button>
      ) : null}
    </div>
  )
}

// Cancel an order or a bracket: the server lists every open order it ends,
// and Face ID / Touch ID signs exactly that list. After a cancel with an
// unknown outcome, another one is offered here only as the server offers it.
import * as UI from 'one/ui'
import { useEffect } from 'react'
import { conn } from '../lib/conn'
import { account } from '../lib/data'
import { tradeGate } from '../lib/gate'
import { haptic } from '../lib/haptics'
import { intents, outcomeOf, unknownCancels } from '../lib/intents'
import { sheetRoom } from '../lib/layout'
import { cancelPhase, reviewCancel, sendCancel, type CancelTarget } from '../lib/orders'
import { closeAnswered, closeOrderSheet } from '../lib/orderSheet'
import { tail } from '../lib/orderFlow'
import { useStore } from '../lib/store'
import { pt } from '../lib/textScale'
import { cancelHeadline, plainWords } from '../lib/ticket'
import { canSend } from '../lib/ticketMachine'
import { EnvTag } from './bits'
import { IntentNotice } from './IntentNotice'
import { IntentOutcome, IntentReview, SendButton } from './IntentView'
import { windowShape } from './reserve'
import { SheetBody, SheetTitle } from './SheetBody'
import { SaysOutcome } from './visible'

export function CancelReview({ target }: { target: CancelTarget }) {
  const c = useStore(conn)
  const gate = tradeGate(c)
  const phase = useStore(cancelPhase)
  const list = useStore(intents)
  const orders = useStore(account, (a) => a?.orders)
  const shape = useStore(windowShape)
  const sending = phase.kind === 'sending'
  const sent = phase.kind === 'sent' ? (list.find((i) => i.id === phase.intent.id) ?? phase.intent) : undefined
  const mine = (orders ?? []).filter((o) => o.accountNumber === target.accountNumber && (o.id === target.orderId || (!!target.complexOrderId && o.complexOrderId === target.complexOrderId)))
  // the review of another cancel says itself that the first one is unknown
  const reviewed = phase.kind === 'reviewing' || canSend(phase) || sending
  const unknown = unknownCancels(list, mine, [target.after, sent?.id]).filter((i) => !(reviewed && i.id === target.after))
  // over, with nothing cancelled: what is open now can be reviewed anew
  const over = phase.kind === 'failed' || (!!sent && ['refused', 'expired', 'rejected'].includes(sent.outcome) && !sent.broker?.cancelResult)

  const done = sent && outcomeOf(sent).tone
  useEffect(() => {
    if (done === 'bad') haptic.error()
    if (done !== 'ok') return
    // the order's row follows the cancel from here
    haptic.success()
    closeAnswered()
  }, [done])

  return (
    <UI.Sheet.Root open onOpenChange={(v) => !v && closeOrderSheet()}>
      <UI.Sheet.Viewport>
        <UI.Sheet.Popup>
          <SheetBody testID="cancel-review" style={{ padding: 16, gap: 12, maxHeight: shape ? sheetRoom(shape) : '88vh', overflowY: 'auto' }}>
            <SaysOutcome />
            <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
              <SheetTitle>{target.after ? 'Cancel again' : target.complexOrderId ? 'Cancel bracket' : 'Cancel order'}</SheetTitle>
              <EnvTag env={canSend(phase) || sending ? phase.intent.env : c.status?.env} />
              <span className="grow" />
              <span className="muted" style={{ fontSize: pt(12) }}>
                account {tail(target.accountNumber)}
              </span>
            </div>
            {phase.kind === 'reviewing' ? <span className="muted">Asking the server what is open…</span> : null}
            {canSend(phase) || sending ? <IntentReview intent={phase.intent} /> : null}
            {phase.kind === 'failed' ? phase.messages.map((m, n) => <span key={n} className="down">{plainWords(m)}</span>) : null}
            {'note' in phase && phase.note ? <span className="accent" data-testid="cancel-note">{plainWords(phase.note)}</span> : null}
            {sent && !unknown.includes(sent) ? <IntentOutcome intent={sent} testID="cancel-outcome" /> : null}
            {unknown.map((i) => (
              <IntentNotice key={i.id} intent={i} testID={`cancel-unknown-${i.id}`} />
            ))}
            {gate.modifyReason ? <span className="bannerWarn">{gate.modifyReason}</span> : null}
            {canSend(phase) || sending ? <SendButton phase={phase} canSend={gate.canModify} onSend={() => void sendCancel()} testID="cancel-send" text={cancelHeadline(phase.intent)} /> : null}
            <div className="row" style={{ gap: 10 }}>
              <button type="button" className="btn" style={{ flex: 1, minHeight: 48 }} disabled={sending} onClick={closeOrderSheet} data-testid="cancel-close">
                {canSend(phase) || sending ? 'Do not cancel' : 'Close'}
              </button>
              {over ? (
                <button type="button" className="btn btnPrimary" style={{ flex: 1, minHeight: 48 }} disabled={!gate.canModify} onClick={() => void reviewCancel(target)} data-testid="cancel-review-again">
                  Review again
                </button>
              ) : null}
            </div>
          </SheetBody>
        </UI.Sheet.Popup>
      </UI.Sheet.Viewport>
    </UI.Sheet.Root>
  )
}

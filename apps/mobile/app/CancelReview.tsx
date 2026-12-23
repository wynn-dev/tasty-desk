// Cancel an order or a bracket: the server lists every open order it ends,
// and Face ID / Touch ID signs exactly that list. After a cancel with an
// unknown outcome, another one is offered here only as the server offers it.
import * as UI from 'one/ui'
import { useEffect, useRef, useState } from 'react'
import { conn } from '../lib/conn'
import { account } from '../lib/data'
import { tradeGate } from '../lib/gate'
import { haptic } from '../lib/haptics'
import { intents, outcomeOf, unknownCancels } from '../lib/intents'
import { sheetRoom } from '../lib/layout'
import { cancelPhase, editCancel, reviewCancel, sendCancel, type CancelTarget } from '../lib/orders'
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

export function CancelReview({ target, onDone }: { target: CancelTarget | null; onDone: () => void }) {
  return target ? <Sheet target={target} onDone={onDone} /> : null
}

function Sheet({ target: opened, onDone }: { target: CancelTarget; onDone: () => void }) {
  const [target, setTarget] = useState(opened)
  const c = useStore(conn)
  const gate = tradeGate(c)
  const phase = useStore(cancelPhase)
  const list = useStore(intents)
  const orders = useStore(account, (a) => a?.orders)
  const shape = useStore(windowShape)
  // what a cancel from before this sheet came to is not this one's result
  const before = useRef(phase.kind === 'sent' ? phase.intent.id : undefined).current
  const sending = phase.kind === 'sending'
  const sent = phase.kind === 'sent' && phase.intent.id !== before ? (list.find((i) => i.id === phase.intent.id) ?? phase.intent) : undefined
  const mine = (orders ?? []).filter((o) => o.accountNumber === target.accountNumber && (o.id === target.orderId || (!!target.complexOrderId && o.complexOrderId === target.complexOrderId)))
  // the review of another cancel says itself that the first one is unknown
  const reviewed = phase.kind === 'reviewing' || canSend(phase) || sending
  const unknown = unknownCancels(list, mine, [target.after, sent?.id]).filter((i) => !(reviewed && i.id === target.after))
  // over, with nothing cancelled: what is open now can be reviewed anew
  const over = phase.kind === 'failed' || (!!sent && ['refused', 'expired', 'rejected'].includes(sent.outcome) && !sent.broker?.cancelResult)

  useEffect(() => {
    void reviewCancel(target)
    return editCancel
  }, [target])

  const done = sent && outcomeOf(sent).tone
  useEffect(() => {
    if (done === 'bad') haptic.error()
    if (done !== 'ok') return
    // the order's row follows the cancel from here
    haptic.success()
    onDone()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [done])

  return (
    <UI.Sheet.Root open onOpenChange={(v) => !v && !sending && onDone()}>
      <UI.Sheet.Viewport>
        <UI.Sheet.Popup>
          <SheetBody testID="cancel-review" style={{ padding: 16, gap: 12, maxHeight: shape ? sheetRoom(shape) : '88vh', overflowY: 'auto' }}>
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
              <IntentNotice key={i.id} intent={i} testID={`cancel-unknown-${i.id}`} onCancel={setTarget} />
            ))}
            {!gate.canModify && gate.reason ? <span className="bannerWarn">{gate.reason}</span> : null}
            {canSend(phase) || sending ? <SendButton phase={phase} canSend={gate.canModify} onSend={() => void sendCancel()} testID="cancel-send" text={cancelHeadline(phase.intent)} /> : null}
            <div className="row" style={{ gap: 10 }}>
              <button type="button" className="btn" style={{ flex: 1, minHeight: 48 }} disabled={sending} onClick={onDone} data-testid="cancel-close">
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

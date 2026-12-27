// Cancel an order or a bracket: the server lists every open order it ends,
// and Face ID / Touch ID signs exactly that list. After a cancel with an
// unknown outcome, another one is offered here only as the server offers it.
import { replacements } from '@tasty-desk/core/replaced'
import { nameOf } from '@tasty-desk/core/symbols'
import * as UI from 'one/ui'
import { useEffect } from 'react'
import { cancelChoice, stopsLost } from '../lib/cancelList'
import { conn } from '../lib/conn'
import { account } from '../lib/data'
import { tradeGate } from '../lib/gate'
import { haptic } from '../lib/haptics'
import { intents, outcomeOf, unknownCancels } from '../lib/intents'
import { sheetRoom } from '../lib/layout'
import { cancelPhase, reviewCancel, sendCancel, type CancelTarget } from '../lib/orders'
import { closeAnswered, closeOrderSheet, openCancel } from '../lib/orderSheet'
import { useStore } from '../lib/store'
import { cancelHeadline, plainWords } from '../lib/ticket'
import { canSend } from '../lib/ticketMachine'
import { useOrders } from '../lib/useOrders'
import { IntentNotice } from './IntentNotice'
import { IntentOutcome, SendButton, Summary } from './IntentView'
import { windowShape } from './reserve'
import { SheetBody } from './SheetBody'
import { Alert, SheetHead } from './TicketParts'
import { SaysOutcome } from './visible'

/** `from`: the order whose bracket is listed. */
export function CancelReview({ target, from }: { target: CancelTarget; from?: string }) {
  const c = useStore(conn)
  const gate = tradeGate(c)
  const phase = useStore(cancelPhase)
  const list = useStore(intents)
  const orders = useStore(account, (a) => a?.orders)
  const positions = useStore(account, (a) => a?.positions)
  const { working } = useOrders()
  const shape = useStore(windowShape)
  const sending = phase.kind === 'sending'
  const sent = phase.kind === 'sent' ? (list.find((i) => i.id === phase.intent.id) ?? phase.intent) : undefined
  const mine = (orders ?? []).filter((o) => o.accountNumber === target.accountNumber && (o.id === target.orderId || (!!target.complexOrderId && o.complexOrderId === target.complexOrderId)))
  // the review of another cancel says itself that the first one is unknown
  const reviewed = phase.kind === 'reviewing' || canSend(phase) || sending
  const unknown = unknownCancels(list, mine, [target.after, sent?.id]).filter((i) => !(reviewed && i.id === target.after))
  // over, with nothing cancelled: what is open now can be reviewed anew
  const over = phase.kind === 'failed' || (!!sent && ['refused', 'expired', 'rejected'].includes(sent.outcome) && !sent.broker?.cancelResult)

  const choice = phase.kind === 'sent' ? undefined : cancelChoice(target, from, working)
  const bare = canSend(phase) || sending ? stopsLost(phase.intent, positions ?? [], working, (o) => !!replacements({ orders: orders ?? [], intents: list }).maybeReplacedBy(o)) : []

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
          <SheetBody testID="cancel-review" style={{ maxHeight: shape ? sheetRoom(shape) : '88vh', overflowY: 'auto' }}>
            <SaysOutcome />
            <SheetHead title={target.after ? 'Cancel again' : target.complexOrderId ? 'Cancel bracket' : 'Cancel order'} env={canSend(phase) || sending ? phase.intent.env : c.status?.env} account={target.accountNumber} />
            <div className="tkPart tkAsk">
              {choice ? (
                <div className="tkSides tkChoice" role="radiogroup">
                  {(['order', 'bracket'] as const).map((k) => {
                    const on = (k === 'bracket') === !!target.complexOrderId
                    return (
                      <button key={k} type="button" role="radio" aria-checked={on} className={on ? 'tkSide tkOn' : 'tkSide'} disabled={sending} onClick={() => !on && openCancel(choice[k], k === 'bracket' ? choice.from : undefined)} data-testid={`cancel-only-${k}`}>
                        {k === 'order' ? 'This order' : 'Whole bracket'}
                      </button>
                    )
                  })}
                </div>
              ) : null}
              {bare.map((p) => (
                <Alert key={p.key} text={`${nameOf(p.symbol, p.instrumentType)} is left without a stop`} testID="cancel-stop-lost" />
              ))}
              {phase.kind === 'reviewing' ? (
                <div className="tkRow tkAsking">
                  <UI.Spinner size="regular" />
                  <span className="tkNote">Asking the server what is open</span>
                </div>
              ) : null}
              {canSend(phase) || sending ? (
                <>
                  <div data-testid="review-summary">
                    <Summary intent={phase.intent} />
                  </div>
                  {phase.intent.warnings.map((w, n) => (
                    <Alert key={n} text={w.message} />
                  ))}
                </>
              ) : null}
              {phase.kind === 'failed' ? phase.messages.map((m, n) => <span key={n} className="tkSaid down">{plainWords(m)}</span>) : null}
              {'note' in phase && phase.note ? <Alert text={phase.note} testID="cancel-note" /> : null}
              {sent && !unknown.includes(sent) ? <IntentOutcome intent={sent} testID="cancel-outcome" /> : null}
              {unknown.map((i) => (
                <IntentNotice key={i.id} intent={i} testID={`cancel-unknown-${i.id}`} />
              ))}
              {gate.modifyReason ? <span className="tkWhy">{gate.modifyReason}</span> : null}
              {canSend(phase) || sending ? <SendButton phase={phase} canSend={gate.canModify} onSend={() => void sendCancel()} testID="cancel-send" text={cancelHeadline(phase.intent)} /> : null}
              <div className="tkRow">
                <button type="button" className="tkMain tkPlain" disabled={sending} onClick={closeOrderSheet} data-testid="cancel-close">
                  {canSend(phase) || sending ? 'Do not cancel' : 'Close'}
                </button>
                {over ? (
                  <button type="button" className="tkMain" disabled={!gate.canModify} onClick={() => void reviewCancel(target)} data-testid="cancel-review-again">
                    Review again
                  </button>
                ) : null}
              </div>
            </div>
          </SheetBody>
        </UI.Sheet.Popup>
      </UI.Sheet.Viewport>
    </UI.Sheet.Root>
  )
}

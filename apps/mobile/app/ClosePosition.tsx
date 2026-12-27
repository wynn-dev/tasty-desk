// Close one stock position: the one order that ends it, as the server stored it,
// and under it the button that signs exactly that. Nothing can be typed here:
// the size is all of it, and the price is the one it could trade at when it was
// reviewed (lib/closePosition.ts).
import { nameOf } from '@tasty-desk/core/symbols'
import * as UI from 'one/ui'
import { useEffect } from 'react'
import type { CloseTarget } from '../lib/closePosition'
import { conn } from '../lib/conn'
import { tradeGate } from '../lib/gate'
import { haptic } from '../lib/haptics'
import { intents, outcomeOf } from '../lib/intents'
import { closePhase, reviewClose, sendClose } from '../lib/orders'
import { closeAnswered, closeOrderSheet } from '../lib/orderSheet'
import { useStore } from '../lib/store'
import { useQuoteSubs } from '../lib/subs'
import { plainWords } from '../lib/ticket'
import { canSend } from '../lib/ticketMachine'
import { askRoom } from '../lib/ticketSheet'
import { IntentOutcome, SendButton } from './IntentView'
import { windowShape } from './reserve'
import { SheetBody } from './SheetBody'
import { Alert, LateSpinner, SheetHead, Why } from './TicketParts'
import { Stored } from './TicketReview'
import { SaysOutcome } from './visible'

export function ClosePosition({ target: t }: { target: CloseTarget }) {
  const c = useStore(conn)
  const gate = tradeGate(c)
  const phase = useStore(closePhase)
  const list = useStore(intents)
  const shape = useStore(windowShape)
  // its price has to be there for another review
  useQuoteSubs([t.streamerSymbol])
  const sending = phase.kind === 'sending'
  const sent = phase.kind === 'sent' ? (list.find((i) => i.id === phase.intent.id) ?? phase.intent) : undefined
  // over, and nothing went out: what is held now can be reviewed anew
  const over = phase.kind === 'failed' || (!!sent && ['refused', 'expired', 'rejected'].includes(sent.outcome))

  const done = sent && outcomeOf(sent).tone
  useEffect(() => {
    if (done === 'bad') haptic.error()
    if (done !== 'ok') return
    haptic.success()
    closeAnswered()
  }, [done])

  return (
    <UI.Sheet.Root open onOpenChange={(v) => !v && closeOrderSheet()}>
      <UI.Sheet.Viewport>
        <UI.Sheet.Popup>
          <SheetBody testID="close-position" style={{ maxHeight: shape ? askRoom(shape) : '88vh', overflowY: 'auto' }}>
            <SaysOutcome />
            <SheetHead title={`${t.held > 0 ? 'Sell' : 'Buy'} to close ${Math.abs(t.held)} ${nameOf(t.symbol, 'Equity')}`} env={canSend(phase) || sending ? phase.intent.env : t.env} />
            <div className="tkPart tkAsk">
              {phase.kind === 'reviewing' ? (
                <div className="tkRow tkAsking">
                  <LateSpinner />
                  <span className="tkNote">Asking the server to review it</span>
                </div>
              ) : null}
              {canSend(phase) || sending ? <Stored intent={phase.intent} terms /> : null}
              {canSend(phase) || sending ? phase.intent.warnings.map((w, n) => <Alert key={n} text={w.message} />) : null}
              {phase.kind === 'failed'
                ? phase.messages.map((m, n) => (
                    <span key={n} className="tkSaid down" data-testid="close-why">
                      {plainWords(m)}
                    </span>
                  ))
                : null}
              {'note' in phase && phase.note ? <Alert text={phase.note} testID="close-note" /> : null}
              {sent ? <IntentOutcome intent={sent} testID="close-outcome" /> : null}
              {!gate.canTrade && !sent ? <Why text={gate.reason ?? 'Trading is off.'} /> : null}
              {(canSend(phase) && gate.canTrade) || sending ? <SendButton phase={phase} canSend={gate.canTrade} onSend={() => void sendClose()} testID="close-send" /> : null}
              <div className="tkRow">
                <button type="button" className="tkMain tkPlain" disabled={sending} onClick={closeOrderSheet} data-testid="close-keep">
                  {sent ? 'Done' : 'Keep position'}
                </button>
                {over ? (
                  <button type="button" className="tkMain" disabled={!gate.canPreview} onClick={() => void reviewClose(t)} data-testid="close-review-again">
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

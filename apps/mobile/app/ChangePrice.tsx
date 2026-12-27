// Change a working order's price: from its price button in Orders, or by
// dragging its line on the chart. Reviewed on the server first; then Face ID /
// Touch ID signs exactly the reviewed change.
import { namedLeg, unconfirmedText } from '@tasty-desk/core/orderStatus'
import { canChangeOrder } from '@tasty-desk/core/orders'
import type { Order, OrderIntent } from '@tasty-desk/core/types'
import { One } from 'one'
import * as UI from 'one/ui'
import { useEffect, useState } from 'react'
import { conn } from '../lib/conn'
import { account } from '../lib/data'
import { exactPx } from '../lib/format'
import { tradeGate } from '../lib/gate'
import { haptic } from '../lib/haptics'
import { sheetRoom } from '../lib/layout'
import { changePhase, editChange, reviewChange, sendChange } from '../lib/orders'
import { closeAnswered, closeOrderSheet } from '../lib/orderSheet'
import { tail } from '../lib/orderFlow'
import { commaRefused, parsePrice, USE_POINT } from '../lib/priceText'
import { changeWords, orderHead } from '../lib/reviewWords'
import { useStore } from '../lib/store'
import { useTicks } from '../lib/subs'
import { changeHeadline, orderPrice, plainWords } from '../lib/ticket'
import { canSend } from '../lib/ticketMachine'
import { stepOf, tickAt } from '../lib/ticks'
import { useTextScale } from '../lib/textScale'
import { useOrders } from '../lib/useOrders'
import { IntentOutcome, SendButton, Summary } from './IntentView'
import { PriceBox } from './PriceBox'
import { windowShape } from './reserve'
import { SheetBody } from './SheetBody'
import { Alert, Figures, Row, SheetHead } from './TicketParts'
import { SaysOutcome } from './visible'

/** `price`: where the line was dragged to. */
export function ChangePrice({ order, price }: { order: Order; price?: number }) {
  const c = useStore(conn)
  const gate = tradeGate(c)
  const phase = useStore(changePhase)
  // the order as it is now, not as it was when the sheet opened
  const live = useStore(account, (a) => a?.orders.find((o) => o.id === order.id && o.accountNumber === order.accountNumber))
  const o = live ?? order
  const old = orderPrice(o)
  const [text, setText] = useState(String(price ?? old ?? ''))
  const working = useOrders().working.some((x) => x === live)
  // an order does not carry its tick: no stepping until the server has said it
  const inst = order.legs[0] && namedLeg(order.legs[0]) ? order.legs[0] : undefined
  const table = useTicks([inst])
  const next = parsePrice(text, (p) => inst && tickAt(inst, p, table)) ?? NaN
  const sending = phase.kind === 'sending'
  const shape = useStore(windowShape)

  const accepted = phase.kind === 'sent' && phase.intent.outcome === 'accepted'
  useEffect(() => {
    if (!accepted) return
    haptic.success()
    closeAnswered()
  }, [accepted])

  const edit = (t: string) => {
    setText(t)
    editChange()
  }
  // from the order's own price when the field holds none
  const from = next >= 0 ? next : (old ?? 0)
  const down = inst && stepOf(inst, from, -1, table)
  const up = inst && stepOf(inst, from, 1, table)
  const shown = canSend(phase) || sending ? phase.intent : undefined
  // From the review on, everything here is what the server stored: this phone's copy of the order can be behind it.
  const stored = shown ?? (phase.kind === 'sent' ? phase.intent : undefined)
  // until there is a review, what keeps it off comes first
  const why = (stored ? undefined : gate.previewReason) ?? gate.modifyReason
  const head = orderHead(o)

  // with large text the box takes a line of its own, and the steps stand under it, both whole
  const large = useTextScale() > 1.3
  const field = <PriceBox value={text} onChange={edit} label="New price" testID="change-input" className="tkNewIn" style={{ textAlign: 'center' }} />
  const step = (to: typeof down, sign: string, name: string, id: string) => (
    <button type="button" className="tkBy" disabled={!to} aria-label={`${name} one tick${to ? `, ${exactPx(to.by)}` : ''}`} data-testid={id} onClick={() => to && edit(String(to.to))}>
      {sign}
      {to ? exactPx(to.by) : ''}
    </button>
  )
  const less = step(down, '−', 'Down', 'change-down')
  const more = step(up, '+', 'Up', 'change-up')

  return (
    <UI.Sheet.Root open onOpenChange={(v) => !v && closeOrderSheet()}>
      <UI.Sheet.Viewport>
        <UI.Sheet.Popup>
          <SheetBody testID="change-price" style={{ maxHeight: shape ? sheetRoom(shape) : '88vh', overflowY: 'auto' }}>
            <SaysOutcome />
            <SheetHead title="Change price" env={stored?.env ?? c.status?.env}>
              {canSend(phase) ? (
                <button type="button" className="tkHeadBtn" onClick={editChange} data-testid="change-edit">
                  Edit
                </button>
              ) : null}
            </SheetHead>
            <div className="tkPart tkAsk">
              {stored ? (
                <Stored intent={stored} />
              ) : (
                <>
                  <span className="tkOrder">
                    {head.title}
                    {unconfirmedText(o)}
                  </span>
                  <span className="tkTerms2">{head.terms}</span>
                  {phase.kind === 'reviewing' ? (
                    <Asked order={o} was={head.terms} />
                  ) : (
                    <>
                      <div className="tkNew">
                        {large ? null : less}
                        {field}
                        {large ? null : more}
                      </div>
                      {large ? (
                        <div className="tkRow">
                          {less}
                          {more}
                        </div>
                      ) : null}
                      {commaRefused(text, next) ? <span className="tkSaid down">{USE_POINT}</span> : null}
                    </>
                  )}
                </>
              )}
              {phase.kind === 'sent' ? <IntentOutcome intent={phase.intent} testID="change-outcome" /> : null}
              {phase.kind === 'failed' ? phase.messages.map((m, i) => <span key={i} className="tkSaid down">{plainWords(m)}</span>) : null}
              {'note' in phase && phase.note ? <Alert text={phase.note} /> : null}
              {shown?.warnings.map((w, n) => <Alert key={n} text={w.message} />)}
              {!working && phase.kind !== 'sent' ? <Alert text="This order is no longer working." /> : null}
              {why ? <span className="tkWhy">{why}</span> : null}
              {canSend(phase) || phase.kind === 'sending' ? <SendButton phase={phase} canSend={gate.canModify} onSend={() => void sendChange()} testID="change-send" text={changeHeadline(phase.intent)} /> : null}
              <div className="tkRow">
                <button type="button" className="tkMain tkPlain" disabled={sending} onClick={closeOrderSheet} data-testid="change-keep">
                  {phase.kind === 'sent' ? 'Close' : shown ? 'Do not change' : `Keep ${exactPx(old)}`}
                </button>
                {!shown && phase.kind !== 'sent' ? (
                  <button
                    type="button"
                    className="tkMain"
                    disabled={!working || !canChangeOrder(o) || !gate.canPreview || !(next >= 0) || next === old || phase.kind === 'reviewing'}
                    data-testid="change-review"
                    onClick={() => {
                      One.Keyboard.dismiss()
                      void reviewChange(o, next)
                    }}
                  >
                    {phase.kind === 'reviewing' ? 'Reviewing…' : 'Review change'}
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

/** The order as the server has it, and what it becomes; in the server's own lines where those cannot be told apart (lib/reviewWords.ts). */
function Stored({ intent: i }: { intent: OrderIntent }) {
  const w = changeWords(i)
  return (
    <>
      {w ? <span className="tkOrder">{w.title}</span> : null}
      <div className="tkRows">
        <div data-testid="review-summary">
          {w ? (
            <>
              <Row k="Now" v={w.now} />
              <Row k="Becomes" v={w.becomes} cls="tkBecomes" />
              {w.notes.map((n) => (
                <span key={n} className="tkSaid">
                  {n}
                </span>
              ))}
            </>
          ) : (
            <Summary intent={i} />
          )}
        </div>
        <Figures intent={i} />
        {w ? <Row k={`Order #${i.targetOrderId}`} v={w.account} /> : null}
      </div>
    </>
  )
}

/** The same rows before their figures came. */
function Asked({ order: o, was }: { order: Order; was: string }) {
  const bar = <span className="tkBar" />
  return (
    <div className="tkRows">
      <Row k="Now" v={was} />
      {['Becomes', 'Buying power', 'New buying power', 'Fees'].map((k) => (
        <Row key={k} k={k} v={bar} />
      ))}
      <Row k={`Order #${o.id}`} v={tail(o.accountNumber)} />
    </div>
  )
}

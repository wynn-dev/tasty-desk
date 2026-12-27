// Change a working order's price: from its price button in Orders, or by
// dragging its line on the chart. Reviewed on the server first; then Face ID /
// Touch ID signs exactly the reviewed change.
import { namedLeg, unconfirmedText } from '@tasty-desk/core/orderStatus'
import { canChangeOrder } from '@tasty-desk/core/orders'
import type { Order } from '@tasty-desk/core/types'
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
import { useStore } from '../lib/store'
import { useTicks } from '../lib/subs'
import { changeHeadline, orderPrice, orderWords, plainWords } from '../lib/ticket'
import { canSend } from '../lib/ticketMachine'
import { stepOf, tickAt } from '../lib/ticks'
import { pt, useTextScale } from '../lib/textScale'
import { useOrders } from '../lib/useOrders'
import { EnvTag } from './bits'
import { IntentOutcome, IntentReview, SendButton, Summary } from './IntentView'
import { PriceBox } from './PriceBox'
import { windowShape } from './reserve'
import { SheetBody, SheetTitle } from './SheetBody'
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

  // with large text the box takes a line of its own, and the steps stand under it, both whole
  const large = useTextScale() > 1.3
  const field = <PriceBox value={text} onChange={edit} label="New price" testID="change-input" style={{ ...(large ? {} : { flex: 1 }), minWidth: 0, textAlign: 'center' }} />

  return (
    <UI.Sheet.Root open onOpenChange={(v) => !v && closeOrderSheet()}>
      <UI.Sheet.Viewport>
        <UI.Sheet.Popup>
          <SheetBody testID="change-price" style={{ padding: 16, gap: 12, maxHeight: shape ? sheetRoom(shape) : '88vh', overflowY: 'auto' }}>
            <SaysOutcome />
            <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
              <SheetTitle>Change price</SheetTitle>
              <EnvTag env={stored?.env ?? c.status?.env} />
              <span className="grow" />
              <span className="muted" style={{ fontSize: pt(12) }}>
                #{stored?.targetOrderId ?? o.id} · account {tail(stored?.accountNumber ?? o.accountNumber)}
              </span>
            </div>
            {shown ? (
              <IntentReview intent={shown} />
            ) : phase.kind === 'sent' ? (
              <>
                <Summary intent={phase.intent} />
                <IntentOutcome intent={phase.intent} testID="change-outcome" />
              </>
            ) : (
              <>
                <span className="strong">{orderWords(o)}{unconfirmedText(o)}</span>
                {large ? field : null}
                <div className="row" style={{ gap: 8 }}>
                  <button type="button" className="btn" style={large ? { flex: 1 } : undefined} disabled={!down} aria-label={`Down one tick${down ? `, ${exactPx(down.by)}` : ''}`} data-testid="change-down" onClick={() => down && edit(String(down.to))}>
                    −{down ? exactPx(down.by) : ''}
                  </button>
                  {large ? null : field}
                  <button type="button" className="btn" style={large ? { flex: 1 } : undefined} disabled={!up} aria-label={`Up one tick${up ? `, ${exactPx(up.by)}` : ''}`} data-testid="change-up" onClick={() => up && edit(String(up.to))}>
                    +{up ? exactPx(up.by) : ''}
                  </button>
                </div>
                {commaRefused(text, next) ? <span className="down">{USE_POINT}</span> : null}
              </>
            )}
            {phase.kind === 'failed' ? phase.messages.map((m, i) => <span key={i} className="down">{plainWords(m)}</span>) : null}
            {'note' in phase && phase.note ? <span className="accent">{plainWords(phase.note)}</span> : null}
            {!working && phase.kind !== 'sent' ? <span className="accent">This order is no longer working.</span> : null}
            {why ? <span className="bannerWarn">{why}</span> : null}
            {canSend(phase) || phase.kind === 'sending' ? <SendButton phase={phase} canSend={gate.canModify} onSend={() => void sendChange()} testID="change-send" text={changeHeadline(phase.intent)} /> : null}
            <div className="row" style={{ gap: 10 }}>
              <button type="button" className="btn" style={{ flex: 1, minHeight: 48 }} disabled={sending} onClick={closeOrderSheet} data-testid="change-keep">
                {phase.kind === 'sent' ? 'Close' : shown ? 'Do not change' : `Keep ${exactPx(old)}`}
              </button>
              {!shown && phase.kind !== 'sent' ? (
                <button
                  type="button"
                  className="btn btnPrimary"
                  style={{ flex: 2, minHeight: 48 }}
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
          </SheetBody>
        </UI.Sheet.Popup>
      </UI.Sheet.Viewport>
    </UI.Sheet.Root>
  )
}

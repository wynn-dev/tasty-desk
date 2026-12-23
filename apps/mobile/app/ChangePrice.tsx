// Change a working order's price: from its price button in Orders, or by
// dragging its line on the chart. Reviewed on the server first; then Face ID /
// Touch ID signs exactly the reviewed change.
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
import { changePhase, editChange, isWorking, reviewChange, sendChange } from '../lib/orders'
import { tail } from '../lib/orderFlow'
import { parsePrice } from '../lib/priceText'
import { useStore } from '../lib/store'
import { useTicks } from '../lib/subs'
import { changeHeadline, orderPrice, orderWords, plainWords } from '../lib/ticket'
import { canSend } from '../lib/ticketMachine'
import { stepOf } from '../lib/ticks'
import { pt, useTextScale } from '../lib/textScale'
import { EnvTag } from './bits'
import { IntentOutcome, IntentReview, SendButton, Summary } from './IntentView'
import { PriceBox } from './PriceBox'
import { windowShape } from './reserve'
import { SheetBody, SheetTitle } from './SheetBody'

/** `price`: where the line was dragged to; reviewed at once. */
export function ChangePrice({ order, price, onDone }: { order: Order | null; price?: number; onDone: () => void }) {
  return order ? <Sheet key={`${order.id}:${price ?? ''}`} order={order} price={price} onDone={onDone} /> : null
}

function Sheet({ order, price, onDone }: { order: Order; price?: number; onDone: () => void }) {
  const c = useStore(conn)
  const gate = tradeGate(c)
  const phase = useStore(changePhase)
  // the order as it is now, not as it was when the sheet opened
  const live = useStore(account, (a) => a?.orders.find((o) => o.id === order.id && o.accountNumber === order.accountNumber))
  const o = live ?? order
  const old = orderPrice(o)
  const [text, setText] = useState(String(price ?? old ?? ''))
  const next = parsePrice(text) ?? NaN
  const working = !!live && isWorking(live)
  // an order does not carry its tick: no stepping until the server has said it
  const inst = order.legs[0]
  const table = useTicks([inst])
  const sending = phase.kind === 'sending'
  const shape = useStore(windowShape)

  useEffect(() => {
    editChange()
    if (price !== undefined && gate.canPreview) void reviewChange(order, price)
    return editChange
    // once per sheet: it is keyed by order and price
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const accepted = phase.kind === 'sent' && phase.intent.outcome === 'accepted'
  useEffect(() => {
    if (!accepted) return
    haptic.success()
    onDone()
    // eslint-disable-next-line react-hooks/exhaustive-deps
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

  // with large text the box takes a line of its own, and the steps stand under it, both whole
  const large = useTextScale() > 1.3
  const field = <PriceBox value={text} onChange={edit} label="New price" testID="change-input" style={{ ...(large ? {} : { flex: 1 }), minWidth: 0, textAlign: 'center' }} />

  return (
    <UI.Sheet.Root open onOpenChange={(v) => !v && !sending && onDone()}>
      <UI.Sheet.Viewport>
        <UI.Sheet.Popup>
          <SheetBody testID="change-price" style={{ padding: 16, gap: 12, maxHeight: shape ? sheetRoom(shape) : '88vh', overflowY: 'auto' }}>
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
                <span className="strong">{orderWords(o)}</span>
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
              </>
            )}
            {phase.kind === 'failed' ? phase.messages.map((m, i) => <span key={i} className="down">{plainWords(m)}</span>) : null}
            {'note' in phase && phase.note ? <span className="accent">{plainWords(phase.note)}</span> : null}
            {!working && phase.kind !== 'sent' ? <span className="accent">This order is no longer working.</span> : null}
            {!gate.canModify && gate.reason ? <span className="bannerWarn">{gate.reason}</span> : null}
            {canSend(phase) || phase.kind === 'sending' ? <SendButton phase={phase} canSend={gate.canModify} onSend={() => void sendChange()} testID="change-send" text={changeHeadline(phase.intent)} /> : null}
            <div className="row" style={{ gap: 10 }}>
              <button type="button" className="btn" style={{ flex: 1, minHeight: 48 }} disabled={sending} onClick={onDone} data-testid="change-keep">
                {phase.kind === 'sent' ? 'Close' : shown ? 'Do not change' : `Keep ${exactPx(old)}`}
              </button>
              {!shown && phase.kind !== 'sent' ? (
                <button
                  type="button"
                  className="btn btnPrimary"
                  style={{ flex: 2, minHeight: 48 }}
                  disabled={!working || !gate.canPreview || !(next >= 0) || next === old || phase.kind === 'reviewing'}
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

// Change a working order's price: from its price button in Orders, or by
// dragging its line on the chart. Reviewed on the server first; then Face ID /
// Touch ID signs exactly the reviewed change.
import type { Order } from '@tasty-desk/core/types'
import { One } from 'one'
import * as UI from 'one/ui'
import { useEffect, useState } from 'react'
import { conn } from '../lib/conn'
import { account } from '../lib/data'
import { biometry } from '../lib/device'
import { exactPx } from '../lib/format'
import { tradeGate } from '../lib/gate'
import { haptic } from '../lib/haptics'
import { changePhase, editChange, isWorking, reviewChange, sendChange } from '../lib/orders'
import { tail } from '../lib/orderFlow'
import { parsePrice, priceText } from '../lib/priceText'
import { useStore } from '../lib/store'
import { useTicks } from '../lib/subs'
import { intentPrice, nudgePrice, orderPrice, orderWords } from '../lib/ticket'
import { canSend } from '../lib/ticketMachine'
import { tickAt } from '../lib/ticks'
import { EnvTag } from './bits'
import { IntentOutcome, IntentReview } from './IntentView'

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
  const tick = inst && tickAt(inst, from, table)
  const step = tick ? `, ${exactPx(tick)}` : ''
  const nudge = (dir: 1 | -1) => {
    const to = nudgePrice(inst, from, dir, table)
    if (to !== undefined) edit(String(to))
  }
  const shown = canSend(phase) || sending ? phase.intent : undefined

  return (
    <UI.Sheet.Root open onOpenChange={(v) => !v && !sending && onDone()}>
      <UI.Sheet.Viewport>
        <UI.Sheet.Popup>
          <div className="td sheetBody" style={{ padding: 16, gap: 12 }} data-testid="change-price">
            <div className="row" style={{ gap: 8 }}>
              <UI.Sheet.Title>
                <span className="lbl">Change price</span>
              </UI.Sheet.Title>
              <EnvTag env={c.status?.env} />
              <span className="grow" />
              <span className="muted" style={{ fontSize: 12 }}>
                #{o.id} · {tail(o.accountNumber)}
              </span>
            </div>
            <span className="strong">{orderWords(o)}</span>
            {shown ? (
              <>
                <span style={{ fontSize: 22, fontWeight: 700 }}>
                  <span className="muted">{exactPx(old)}</span> → <span className="accent">{exactPx(intentPrice(shown))}</span>
                </span>
                <IntentReview intent={shown} />
              </>
            ) : phase.kind === 'sent' ? (
              <IntentOutcome intent={phase.intent} testID="change-outcome" />
            ) : (
              <div className="row" style={{ gap: 8 }}>
                <button type="button" className="btn" disabled={!tick} aria-label={`Down one tick${step}`} data-testid="change-down" onClick={() => nudge(-1)}>
                  −{tick ? exactPx(tick) : ''}
                </button>
                <input
                  className="input"
                  style={{ flex: 1, textAlign: 'center' }}
                  inputMode="decimal"
                  value={text}
                  aria-label="New price"
                  data-testid="change-input"
                  onChange={(e) => edit(priceText((e.target as HTMLInputElement).value))}
                />
                <button type="button" className="btn" disabled={!tick} aria-label={`Up one tick${step}`} data-testid="change-up" onClick={() => nudge(1)}>
                  +{tick ? exactPx(tick) : ''}
                </button>
              </div>
            )}
            {phase.kind === 'failed' ? phase.messages.map((m, i) => <span key={i} className="down">{m}</span>) : null}
            {'note' in phase && phase.note ? <span className="accent">{phase.note}</span> : null}
            {!working && phase.kind !== 'sent' ? <span className="accent">This order is no longer working.</span> : null}
            {!gate.canModify && gate.reason ? <span className="bannerWarn">{gate.reason}</span> : null}
            <div className="row" style={{ gap: 10 }}>
              <button type="button" className="btn" style={{ flex: 1, height: 48 }} disabled={sending} onClick={onDone} data-testid="change-keep">
                {phase.kind === 'sent' ? 'Close' : `Keep ${exactPx(old)}`}
              </button>
              {shown ? (
                <button
                  type="button"
                  className="btn btnPrimary"
                  style={{ flex: 2, height: 48 }}
                  disabled={sending || !gate.canModify}
                  data-testid="change-send"
                  onClick={() => {
                    haptic.tap('medium')
                    void sendChange()
                  }}
                >
                  {sending ? 'Sending…' : `Change to ${exactPx(intentPrice(shown))} · ${biometry().name}`}
                </button>
              ) : phase.kind !== 'sent' ? (
                <button
                  type="button"
                  className="btn btnPrimary"
                  style={{ flex: 2, height: 48 }}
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
          </div>
        </UI.Sheet.Popup>
      </UI.Sheet.Viewport>
    </UI.Sheet.Root>
  )
}

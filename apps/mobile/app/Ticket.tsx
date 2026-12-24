// The trade ticket. Stocks, options (multi-leg), futures; limit, market,
// stop, stop-limit; DAY / GTC / EXT / GTC EXT / GTD; OTOCO brackets.
// Always reviewed first: the server dry-runs and stores the exact order. The
// send button spells out that stored order, and Face ID / Touch ID signs it.
import { orderNow } from '@tasty-desk/core/changed'
import { isOption, nameOf } from '@tasty-desk/core/symbols'
import type { OrderType, PriceEffect, TimeInForce } from '@tasty-desk/core/types'
import { One } from 'one'
import * as UI from 'one/ui'
import { useEffect, useRef, useState } from 'react'
import { showInTicket, unseen } from '../lib/answers'
import { conn } from '../lib/conn'
import { account, everyOrder, positionQty, positionStale } from '../lib/data'
import { exactPx, px } from '../lib/format'
import { tradeGate, type Gate } from '../lib/gate'
import { dateToDay, dayToDate, gtdDefault, gtdRange } from '../lib/gtd'
import { haptic } from '../lib/haptics'
import { intents } from '../lib/intents'
import { useKeyboardHeight } from '../lib/keyboard'
import { tradable } from '../lib/openContract'
import { signedWords, tail } from '../lib/orderFlow'
import { editTicket, newTicket, review, send, ticketPhase } from '../lib/orders'
import { commaRefused, parsePrice, parseQuantity, USE_POINT } from '../lib/priceText'
import { atPrice, effectOf, pinEffect, withMid } from '../lib/pricing'
import { useFresh, useQuote } from '../lib/quotes'
import { ticket, ui } from '../lib/state'
import { useStore } from '../lib/store'
import { useNetPrices, useQuoteSubs, useTicks } from '../lib/subs'
import { ORDER_TYPES, TIFS, describeChanged, describeOrder, draftOf, dropLeg, emptyDraft, flipLeg, plainWords, withOrderType, type TicketDraft } from '../lib/ticket'
import { isLost, type Sent } from '../lib/ticketMachine'
import { tickAt, ticks, type Ticked } from '../lib/ticks'
import { pt } from '../lib/textScale'
import { EnvTag, Seg } from './bits'
import { IntentOutcome, IntentReview, SendButton } from './IntentView'
import { PriceBox } from './PriceBox'
import { useVisible } from './visible'

/** Buy or sell it: side by side, under each other when its name needs the room. */
const EITHER = { flex: '1 0 auto', maxWidth: '100%', padding: '8px 14px' } as const

export function Ticket({ testID = 'ticket' }: { testID?: string }) {
  const d = useStore(ticket)
  const phase = useStore(ticketPhase)
  const c = useStore(conn)
  // a position that was tapped, else what every panel follows
  const contract = useStore(ui, (s) => s.contract)
  const symbol = useStore(ui, (s) => s.contract ?? s.symbol)
  const positions = useStore(account, (a) => a?.positions)
  const offered = contract ? tradable(contract, positions) : symbol
  const name = nameOf(symbol.symbol, symbol.instrumentType)
  const gate = tradeGate(c)
  // the number pad has no Done key: Review and Send stay above it
  const keys = useKeyboardHeight()
  const covered = keys ? `max(0px, calc(${keys}px - var(--below, 0px)))` : 0
  // and the field being typed in scrolls clear of them
  const field = useRef<HTMLElement | null>(null)
  const showField = () => field.current?.scrollIntoView({ block: 'center' })
  useEffect(() => {
    if (keys) requestAnimationFrame(showField)
  }, [keys])
  // What Review answered comes into view from its top, every time: a second
  // failed review scrolls again. A review ends with Send: with room for both,
  // both are in view; without, Send is scrolled to.
  const answer = useRef<HTMLDivElement | null>(null)
  const inReview = phase.kind === 'reviewed' || phase.kind === 'sending'
  const answered = inReview ? phase.intent.id : phase.kind === 'failed' ? phase : phase.kind === 'sent' ? 'sent' : undefined
  useEffect(() => {
    if (answered) requestAnimationFrame(() => answer.current?.scrollIntoView({ block: 'start' }))
  }, [answered])
  useQuoteSubs(d.legs.map((l) => l.instrument.streamerSymbol))
  useTicks([symbol]) // BUY and SELL fill in its mid
  const single = d.legs.length === 1
  const locked = phase.kind === 'sending'
  const isOpt = d.legs.some((l) => isOption(l.instrument.instrumentType))

  // live summary for the button text while editing
  const accountNumber = useStore(account, (a) => a?.accountNumber)
  const summary = describeOrder(pinEffect(d), c.status?.env, positionQty)

  if (!d.legs.length) {
    return (
      <div className="panel grow" data-testid={testID}>
        <TicketHead env={c.status?.env} />
        <div className="col scroll" style={{ flex: 1, minHeight: 0, padding: 16, gap: 12 }}>
          <span className="muted">Stage an order from the chain (tap a bid to sell, an ask to buy), or trade {name}:</span>
          <div className="row" style={{ gap: 10, flexWrap: 'wrap' }}>
            <button
              type="button"
              className="btn"
              style={{ ...EITHER, borderColor: 'var(--up)', color: 'var(--up)' }}
              data-testid="ticket-buy-symbol"
              disabled={!offered}
              onClick={() => offered && editTicket(() => withMid(draftOf([{ instrument: offered, side: 'buy', ratio: 1 }])))}
            >
              BUY {name}
            </button>
            <button
              type="button"
              className="btn"
              style={{ ...EITHER, borderColor: 'var(--down)', color: 'var(--down)' }}
              disabled={!offered}
              onClick={() => offered && editTicket(() => withMid(draftOf([{ instrument: offered, side: 'sell', ratio: 1 }])))}
            >
              SELL {name}
            </button>
          </div>
          {!offered ? <span className="muted">Its quotes are still on their way from the server.</span> : null}
          {gate.reason ? <Why text={gate.reason} /> : null}
        </div>
      </div>
    )
  }

  const set = (fn: (x: TicketDraft) => TicketDraft) => {
    if (locked) return
    editTicket(fn)
  }

  return (
    <div className="panel grow" style={{ paddingBottom: covered }} data-testid={testID}>
      <TicketHead env={c.status?.env} onClear={() => newTicket(emptyDraft())} />
      <div
        className="col scroll"
        style={{ flex: 1 }}
        data-testid="ticket-scroll"
        onFocus={(e) => {
          field.current = e.target as HTMLElement
          if (keys) showField()
        }}
      >
        {d.legs.map((l, i) => (
          <LegRow
            key={l.instrument.symbol}
            index={i}
            single={single}
            disabled={locked}
            draft={d}
            onSide={(side) => set((x) => flipLeg(x, i, side))}
            onRemove={() => set((x) => dropLeg(x, i))}
          />
        ))}

        <div className="section">
          <div className="row" style={{ gap: 10 }}>
            <div className="field" style={{ flex: 1 }}>
              <span className="lbl">{single ? (isOpt ? 'Contracts' : d.legs[0].instrument.instrumentType === 'Future' ? 'Contracts' : 'Shares') : 'Spreads'}</span>
              <div className="row" style={{ gap: 6 }}>
                <button type="button" className="btn" aria-label="Less" disabled={locked} onClick={() => set((x) => ({ ...x, quantity: Math.max(1, x.quantity - 1) }))}>
                  −
                </button>
                <input
                  className="input"
                  data-testid="ticket-qty"
                  aria-label="Quantity"
                  inputMode="numeric"
                  style={{ flex: 1, textAlign: 'center', minWidth: 0 }}
                  value={String(d.quantity)}
                  onChange={(e) => {
                    const v = parseQuantity((e.target as HTMLInputElement).value)
                    set((x) => ({ ...x, quantity: v }))
                  }}
                />
                <button type="button" className="btn" aria-label="More" disabled={locked} onClick={() => set((x) => ({ ...x, quantity: x.quantity + 1 }))}>
                  +
                </button>
              </div>
            </div>
          </div>
          <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
            <Seg<OrderType>
              value={d.orderType}
              testID="ticket-type"
              options={(single ? ORDER_TYPES : ORDER_TYPES.filter((o) => o.id === 'Limit')).map((o) => ({ id: o.id, label: o.label }))}
              onChange={(t) => set((x) => withMid(withOrderType(x, t)))}
            />
            {!single ? (
              <Seg<PriceEffect>
                value={phase.kind === 'sent' ? d.priceEffect : effectOf(d)}
                options={[
                  { id: 'Debit', label: 'DEBIT' },
                  { id: 'Credit', label: 'CREDIT' }
                ]}
                onChange={(e) => set((x) => ({ ...x, priceEffect: e }))}
              />
            ) : null}
          </div>
          <PriceFields draft={d} disabled={locked} onChange={set} />
          <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
            <Seg<TimeInForce>
              value={d.tif}
              testID="ticket-tif"
              options={TIFS.filter((t) => d.orderType !== 'Market' || !t.id.startsWith('GTC')).map((t) => ({ id: t.id, label: t.label }))}
              onChange={(t) => set((x) => ({ ...x, tif: t, gtdDate: undefined }))}
            />
            {d.tif === 'GTD' ? (
              <GtdDate draft={d} disabled={locked} onChange={(gtdDate) => set((x) => ({ ...x, gtdDate }))} />
            ) : null}
          </div>
          {single && d.orderType !== 'Market' ? <Bracket draft={d} disabled={locked} onChange={set} /> : null}
        </div>

        <div ref={answer}>
          <ReviewPanel gate={gate} />
        </div>
      </div>

      {inReview ? null : (
        <div className="col" style={{ padding: 10, gap: 8, borderTop: '1px solid var(--line)', backgroundColor: 'var(--panel)' }}>
          {gate.reason && phase.kind !== 'sent' ? <Why text={gate.reason} /> : null}
          {phase.kind === 'sent' ? (
            <button type="button" className="btn" data-testid="ticket-new" onClick={() => newTicket(emptyDraft())}>
              New order
            </button>
          ) : (
            <button
              type="button"
              className="btn btnPrimary"
              style={{ minHeight: 48 }}
              data-testid="ticket-review"
              disabled={!gate.canPreview || phase.kind === 'reviewing'}
              onClick={() => {
                haptic.tap()
                One.Keyboard.dismiss()
                void review()
              }}
            >
              {phase.kind === 'reviewing' ? 'Reviewing…' : `Review · ${summary}`}
            </button>
          )}
          {!gate.canPreview && gate.previewReason ? <Why text={gate.previewReason} /> : null}
        </div>
      )}
    </div>
  )
}

/** The last day the order is good for, from the system's own picker: no day past the options' expiration can be picked. */
function GtdDate({ draft, disabled, onChange }: { draft: TicketDraft; disabled: boolean; onChange: (day: string) => void }) {
  const { min, max } = gtdRange(draft)
  const day = draft.gtdDate ?? gtdDefault(draft)
  return (
    <UI.DateField
      type="date"
      aria-label="Good till date"
      data-testid="ticket-gtd"
      disabled={disabled}
      value={dayToDate(day)}
      min={dayToDate(day < min ? day : min)}
      max={max ? dayToDate(max) : undefined}
      onValueChange={(v) => v && onChange(dateToDay(v))}
    />
  )
}

function Why({ text }: { text: string }) {
  return (
    <span className="bannerWarn" style={{ fontSize: pt(12) }} data-testid="trade-disabled-reason">
      {text}
    </span>
  )
}

function TicketHead({ env, onClear }: { env: Parameters<typeof EnvTag>[0]['env']; onClear?: () => void }) {
  return (
    <div className="paneHead">
      <span className="lbl">Order ticket</span>
      <EnvTag env={env} testID="ticket-env" />
      <span className="grow" />
      {onClear ? (
        <button type="button" className="iconBtn" onClick={onClear} data-testid="ticket-clear">
          CLEAR
        </button>
      ) : null}
    </div>
  )
}

function LegRow({
  index,
  single,
  draft,
  disabled,
  onSide,
  onRemove
}: {
  index: number
  single: boolean
  draft: TicketDraft
  disabled: boolean
  onSide: (s: 'buy' | 'sell') => void
  onRemove: () => void
}) {
  const l = draft.legs[index]
  const q = useQuote(l.instrument.streamerSymbol)
  const fresh = useFresh(l.instrument.streamerSymbol)
  const pos = positionQty(l.instrument.symbol)
  return (
    <div className="section" style={{ gap: 6 }}>
      <div className="row" style={{ gap: 8 }}>
        <Seg<'buy' | 'sell'>
          value={l.side}
          testID={`leg-side-${index}`}
          options={[
            { id: 'buy', label: 'BUY' },
            { id: 'sell', label: 'SELL' }
          ]}
          onChange={(s) => !disabled && onSide(s)}
        />
        <span className="sym grow" style={{ fontSize: pt(13) }}>
          {l.ratio > 1 ? `${l.ratio}× ` : ''}
          {nameOf(l.instrument.symbol, l.instrument.instrumentType)}
        </span>
        {!single ? (
          <button type="button" className="iconBtn" aria-label="Remove leg" disabled={disabled} onClick={onRemove}>
            ✕
          </button>
        ) : null}
      </div>
      <div className="row" style={{ columnGap: 14, flexWrap: 'wrap' }}>
        <span className={fresh ? '' : 'stale'} style={{ fontSize: pt(12) }}>
          <span className="lbl">bid </span>
          {px(q?.bid)}
        </span>
        <span className={fresh ? '' : 'stale'} style={{ fontSize: pt(12) }}>
          <span className="lbl">ask </span>
          {px(q?.ask)}
        </span>
        <span className={fresh ? '' : 'stale'} style={{ fontSize: pt(12) }}>
          <span className="lbl">last </span>
          {px(q?.last)}
        </span>
        {pos ? (
          <span className={positionStale(l.instrument.symbol) ? 'stale' : 'accent'} style={{ fontSize: pt(12) }}>
            pos {pos > 0 ? '+' : ''}
            {pos}
          </span>
        ) : null}
      </div>
    </div>
  )
}

function PriceFields({ draft, disabled, onChange }: { draft: TicketDraft; disabled: boolean; onChange: (fn: (x: TicketDraft) => TicketDraft) => void }) {
  const n = useNetPrices(draft)
  const needsLimit = draft.orderType === 'Limit' || draft.orderType === 'Stop Limit'
  const needsStop = draft.orderType === 'Stop' || draft.orderType === 'Stop Limit'
  return (
    <div className="row" style={{ gap: 10, alignItems: 'flex-start', flexWrap: 'wrap' }}>
      {needsStop ? (
        <PriceInput inst={draft.legs[0].instrument} label="Stop" value={draft.stop} disabled={disabled} testID="ticket-stop" onChange={(v) => onChange((x) => ({ ...x, stop: v }))} />
      ) : null}
      {needsLimit ? (
        <div className="col" style={{ flex: `2 1 ${pt(200)}`, gap: 6 }}>
          <PriceInput
            inst={draft.legs[0].instrument}
            label={draft.legs.length > 1 ? 'Net limit' : 'Limit'}
            value={draft.limit}
            disabled={disabled}
            testID="ticket-limit"
            onChange={(v) => onChange((x) => ({ ...x, limit: v }))}
          />
          {n ? (
            <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
              {(['bid', 'mid', 'ask'] as const).map((k) => (
                <button
                  key={k}
                  type="button"
                  className="chip"
                  // digits of one width: a tick never moves the buttons to another line
                  style={{ flex: '1 0 auto', justifyContent: 'center', fontVariantNumeric: 'tabular-nums' }}
                  data-testid={`ticket-${k}`}
                  disabled={disabled || (k === 'mid' && !n.onTick)}
                  onClick={() => {
                    haptic.select()
                    onChange((x) => atPrice(x, n[k]))
                  }}
                >
                  {`${k.toUpperCase()} ${exactPx(n[k].price)}${draft.legs.length > 1 ? (n[k].effect === 'Credit' ? ' CR' : ' DB') : ''}`}
                </button>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
      {draft.orderType === 'Market' ? <span className="muted" style={{ fontSize: pt(12) }}>Fills at the market. Single leg only.</span> : null}
    </div>
  )
}

/** What was typed last, by contract and box: a refused price is NaN in the draft, and its text is still here after another tab. */
const typedText = new Map<string, string>()

/** `inst`: whose price steps the price has; a spread's are those of its first leg. */
function PriceInput({ inst, label, value, disabled, onChange, testID }: { inst: Ticked; label: string; value?: number; disabled: boolean; onChange: (v: number | undefined) => void; testID: string }) {
  const box = `${inst.symbol} ${testID}`
  const textOf = (v: number | undefined) => (v === undefined ? '' : Number.isNaN(v) ? (typedText.get(box) ?? '') : String(v))
  const [text, setText] = useState(() => textOf(value))
  const table = useStore(ticks) // learnt by `useNetPrices`, beside every price box
  const read = (t: string) => parsePrice(t, (p) => tickAt(inst, p, table))
  const typed = read(text)
  useEffect(() => {
    if (!Object.is(typed, value)) setText(textOf(value))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value])
  // the steps came after the price was typed: what it says now
  useEffect(() => {
    if (Number.isNaN(value) && !Number.isNaN(typed)) onChange(typed)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [typed])
  return (
    <div className="field" style={{ flex: `1 1 ${pt(100)}` }}>
      <span className="lbl">{label}</span>
      <PriceBox
        value={text}
        label={label}
        testID={testID}
        disabled={disabled}
        placeholder="0.00"
        onChange={(t) => {
          setText(t)
          typedText.set(box, t)
          onChange(read(t))
        }}
      />
      {commaRefused(text, typed) ? <span className="down">{USE_POINT}</span> : null}
    </div>
  )
}

function Bracket({ draft, disabled, onChange }: { draft: TicketDraft; disabled: boolean; onChange: (fn: (x: TicketDraft) => TicketDraft) => void }) {
  const on = !!draft.bracket
  return (
    <div className="col" style={{ gap: 8 }}>
      <button
        type="button"
        className={on ? 'chip chipOn' : 'chip'}
        style={{ alignSelf: 'flex-start' }}
        data-testid="ticket-bracket"
        disabled={disabled}
        onClick={() => onChange((x) => ({ ...x, bracket: x.bracket ? undefined : {} }))}
      >
        BRACKET (OTOCO) {on ? 'ON' : 'OFF'}
      </button>
      {on ? (
        <div className="row" style={{ gap: 10, flexWrap: 'wrap' }}>
          <PriceInput inst={draft.legs[0].instrument} label="Take profit" value={draft.bracket?.takeProfit} disabled={disabled} testID="ticket-tp" onChange={(v) => onChange((x) => ({ ...x, bracket: { ...x.bracket, takeProfit: v } }))} />
          <PriceInput inst={draft.legs[0].instrument} label="Stop loss" value={draft.bracket?.stopLoss} disabled={disabled} testID="ticket-sl" onChange={(v) => onChange((x) => ({ ...x, bracket: { ...x.bracket, stopLoss: v } }))} />
        </div>
      ) : null}
    </div>
  )
}

/** The order in the words it was sent with; once it was changed, on the terms it has now, from the record Orders shows. */
function SentOrder({ phase: p }: { phase: Sent }) {
  const now = orderNow(p.intent, { orders: useStore(everyOrder), intents: useStore(intents) })
  return <>{signedWords(now ? { ...p, label: describeChanged(p.intent, now) } : p)}</>
}

function ReviewPanel({ gate }: { gate: Gate }) {
  const p = useStore(ticketPhase)
  const visible = useVisible()
  const kept = useStore(unseen)
  useEffect(() => showInTicket(p, visible), [p, visible, kept])
  if (p.kind === 'editing') return <div className="section"><span className="muted" style={{ fontSize: pt(12) }}>Review shows the buying-power effect and fees before anything is sent.</span></div>
  if (p.kind === 'reviewing') return <div className="section"><span className="muted">Dry run…</span></div>
  if (p.kind === 'failed')
    return (
      <div className="section" data-testid="ticket-review-result">
        <span className="lbl down">Not sent{p.intent ? ` · account ${tail(p.intent.accountNumber)}` : ''}</span>
        {p.messages.map((m, i) => (
          <span key={i} className="down" style={{ fontSize: pt(12) }}>
            {plainWords(m)}
          </span>
        ))}
      </div>
    )
  if (p.kind === 'sent')
    return (
      <div className="section" data-testid="ticket-result">
        <span className="strong" data-testid="ticket-result-order">
          <SentOrder phase={p} />
        </span>
        <IntentOutcome intent={p.intent} testID="ticket-outcome" />
        {isLost(p) && p.note ? (
          <span className="muted" style={{ fontSize: pt(12) }}>
            {plainWords(p.note)}
          </span>
        ) : null}
      </div>
    )
  return (
    <div className="section" data-testid="ticket-review-result">
      <span className="lbl up">Review passed · not sent yet</span>
      <IntentReview intent={p.intent} />
      <span className="faint" style={{ fontSize: pt(11) }}>
        Any change to the ticket cancels this review.
      </span>
      {p.kind === 'reviewed' && p.note ? (
        <span className="accent" style={{ fontSize: pt(12) }} data-testid="ticket-note">
          {plainWords(p.note)}
        </span>
      ) : null}
      {gate.reason ? <Why text={gate.reason} /> : null}
      <SendButton phase={p} canSend={gate.canTrade} onSend={() => void send()} testID="ticket-send" />
    </div>
  )
}

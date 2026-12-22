// The trade ticket. Stocks, options (multi-leg), futures; limit, market,
// stop, stop-limit; DAY / GTC / EXT / GTC EXT / GTD; OTOCO brackets.
// Always reviewed first: the server dry-runs and stores the exact order. The
// send button spells out that stored order, and Face ID / Touch ID signs it.
import { isOption, nameOf } from '@tasty-desk/core/symbols'
import type { OrderType, PriceEffect, TimeInForce } from '@tasty-desk/core/types'
import { One } from 'one'
import { useEffect, useRef, useState } from 'react'
import { conn } from '../lib/conn'
import { account, positionQty } from '../lib/data'
import { exactPx, px } from '../lib/format'
import { tradeGate, type Gate } from '../lib/gate'
import { haptic } from '../lib/haptics'
import { useKeyboardHeight } from '../lib/keyboard'
import { signedWords, tail } from '../lib/orderFlow'
import { editTicket, newTicket, review, send, ticketPhase } from '../lib/orders'
import { parsePrice, parseQuantity, priceText } from '../lib/priceText'
import { atPrice, effectOf, pinEffect, withMid } from '../lib/pricing'
import { useFresh, useQuote } from '../lib/quotes'
import { ticket, ui } from '../lib/state'
import { useStore } from '../lib/store'
import { useNetPrices, useQuoteSubs, useTicks } from '../lib/subs'
import { ORDER_TYPES, TIFS, describeOrder, draftOf, dropLeg, emptyDraft, flipLeg, withOrderType, type TicketDraft } from '../lib/ticket'
import { isLost } from '../lib/ticketMachine'
import { pt } from '../lib/textScale'
import { EnvTag, Seg } from './bits'
import { IntentOutcome, IntentReview, SendButton } from './IntentView'

export function Ticket({ testID = 'ticket' }: { testID?: string }) {
  const d = useStore(ticket)
  const phase = useStore(ticketPhase)
  const c = useStore(conn)
  const symbol = useStore(ui, (s) => s.symbol)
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
          <span className="muted">Stage an order from the chain (tap a bid to sell, an ask to buy), or trade {symbol.symbol}:</span>
          <div className="row" style={{ gap: 10 }}>
            <button
              type="button"
              className="btn"
              style={{ flex: 1, borderColor: 'var(--up)', color: 'var(--up)' }}
              data-testid="ticket-buy-symbol"
              onClick={() => editTicket(() => withMid(draftOf([{ instrument: symbol, side: 'buy', ratio: 1 }])))}
            >
              BUY {symbol.symbol}
            </button>
            <button
              type="button"
              className="btn"
              style={{ flex: 1, borderColor: 'var(--down)', color: 'var(--down)' }}
              onClick={() => editTicket(() => withMid(draftOf([{ instrument: symbol, side: 'sell', ratio: 1 }])))}
            >
              SELL {symbol.symbol}
            </button>
          </div>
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
                value={effectOf(d)}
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
              onChange={(t) => set((x) => ({ ...x, tif: t, gtdDate: t === 'GTD' ? (x.gtdDate ?? nextWeek()) : undefined }))}
            />
            {d.tif === 'GTD' ? (
              <input
                className="input"
                aria-label="Good till date"
                style={{ width: pt(118) }}
                value={d.gtdDate ?? ''}
                placeholder="YYYY-MM-DD"
                onChange={(e) => set((x) => ({ ...x, gtdDate: (e.target as HTMLInputElement).value }))}
              />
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

function nextWeek() {
  return new Date(Date.now() + 7 * 86400_000).toISOString().slice(0, 10)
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
          <span className="accent" style={{ fontSize: pt(12) }}>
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
        <PriceInput label="Stop" value={draft.stop} disabled={disabled} testID="ticket-stop" onChange={(v) => onChange((x) => ({ ...x, stop: v }))} />
      ) : null}
      {needsLimit ? (
        <div className="col" style={{ flex: `2 1 ${pt(200)}`, gap: 6 }}>
          <PriceInput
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
                  style={{ flex: '1 0 auto', justifyContent: 'center' }}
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

function PriceInput({ label, value, disabled, onChange, testID }: { label: string; value?: number; disabled: boolean; onChange: (v: number | undefined) => void; testID: string }) {
  const [text, setText] = useState(value === undefined ? '' : String(value))
  useEffect(() => {
    if (!Object.is(parsePrice(text), value)) setText(value === undefined ? '' : String(value))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value])
  return (
    <div className="field" style={{ flex: `1 1 ${pt(100)}` }}>
      <span className="lbl">{label}</span>
      <input
        className="input"
        data-testid={testID}
        aria-label={label}
        inputMode="decimal"
        disabled={disabled}
        value={text}
        placeholder="0.00"
        onChange={(e) => {
          const t = priceText((e.target as HTMLInputElement).value)
          setText(t)
          onChange(parsePrice(t))
        }}
      />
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
          <PriceInput label="Take profit" value={draft.bracket?.takeProfit} disabled={disabled} testID="ticket-tp" onChange={(v) => onChange((x) => ({ ...x, bracket: { ...x.bracket, takeProfit: v } }))} />
          <PriceInput label="Stop loss" value={draft.bracket?.stopLoss} disabled={disabled} testID="ticket-sl" onChange={(v) => onChange((x) => ({ ...x, bracket: { ...x.bracket, stopLoss: v } }))} />
        </div>
      ) : null}
    </div>
  )
}

function ReviewPanel({ gate }: { gate: Gate }) {
  const p = useStore(ticketPhase)
  if (p.kind === 'editing') return <div className="section"><span className="muted" style={{ fontSize: pt(12) }}>Review shows the buying-power effect and fees before anything is sent.</span></div>
  if (p.kind === 'reviewing') return <div className="section"><span className="muted">Dry run…</span></div>
  if (p.kind === 'failed')
    return (
      <div className="section" data-testid="ticket-review-result">
        <span className="lbl down">Not sent{p.intent ? ` · account ${tail(p.intent.accountNumber)}` : ''}</span>
        {p.messages.map((m, i) => (
          <span key={i} className="down" style={{ fontSize: pt(12) }}>
            {m}
          </span>
        ))}
      </div>
    )
  if (p.kind === 'sent')
    return (
      <div className="section" data-testid="ticket-result">
        <span className="strong" data-testid="ticket-result-order">
          {signedWords(p)}
        </span>
        <IntentOutcome intent={p.intent} testID="ticket-outcome" />
        {isLost(p) && p.note ? (
          <span className="muted" style={{ fontSize: pt(12) }}>
            {p.note}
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
          {p.note}
        </span>
      ) : null}
      {gate.reason ? <Why text={gate.reason} /> : null}
      <SendButton phase={p} canSend={gate.canTrade} onSend={() => void send()} testID="ticket-send" />
    </div>
  )
}

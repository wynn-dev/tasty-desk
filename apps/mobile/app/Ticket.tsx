// The trade ticket. Stocks, options (multi-leg), futures; limit, market,
// stop, stop-limit; DAY / GTC / EXT / GTC EXT / GTD; OTOCO brackets.
// Always reviewed (dry run) first; the send button spells out the frozen,
// reviewed order and is confirmed with Face ID / Touch ID.
import { isOption, optionLabel } from '@tasty-desk/core/symbols'
import type { OrderType, PriceEffect, TimeInForce } from '@tasty-desk/core/types'
import { useEffect, useState } from 'react'
import { conn } from '../lib/conn'
import { positionQty } from '../lib/data'
import { biometry } from '../lib/device'
import { money, px } from '../lib/format'
import { tradeGate } from '../lib/gate'
import { haptic } from '../lib/haptics'
import { editTicket, newTicket, review, send, ticketPhase } from '../lib/orders'
import { netPrices, withMid } from '../lib/pricing'
import { quoteTick, useFresh, useQuote } from '../lib/quotes'
import { ticket, ui } from '../lib/state'
import { useStore } from '../lib/store'
import { useQuoteSubs } from '../lib/subs'
import { ORDER_TYPES, TIFS, describeOrder, emptyDraft, type TicketDraft } from '../lib/ticket'
import { canSend } from '../lib/ticketMachine'
import { EnvTag, Seg } from './bits'

const num = (s: string): number | undefined => {
  const v = Number(s.replace(/[^0-9.]/g, ''))
  return s.trim() === '' || !Number.isFinite(v) ? undefined : v
}

export function Ticket({ testID = 'ticket' }: { testID?: string }) {
  const d = useStore(ticket)
  const phase = useStore(ticketPhase)
  const c = useStore(conn)
  const symbol = useStore(ui, (s) => s.symbol)
  const gate = tradeGate(c)
  const bio = biometry()
  useQuoteSubs(d.legs.map((l) => l.instrument.streamerSymbol))
  const single = d.legs.length === 1
  const locked = phase.kind === 'sending'
  const isOpt = d.legs.some((l) => isOption(l.instrument.instrumentType))

  // live summary for the button text while editing
  const summary = describeOrder(d, c.status?.env, positionQty)

  if (!d.legs.length) {
    return (
      <div className="panel grow" data-testid={testID}>
        <TicketHead env={c.status?.env} />
        <div className="col" style={{ padding: 16, gap: 12 }}>
          <span className="muted">Stage an order from the chain (tap a bid to sell, an ask to buy), or trade {symbol.symbol}:</span>
          <div className="row" style={{ gap: 10 }}>
            <button
              type="button"
              className="btn"
              style={{ flex: 1, borderColor: 'var(--up)', color: 'var(--up)' }}
              data-testid="ticket-buy-symbol"
              onClick={() => editTicket((x) => withMid({ ...x, legs: [{ instrument: symbol, side: 'buy', ratio: 1 }] }))}
            >
              BUY {symbol.symbol}
            </button>
            <button
              type="button"
              className="btn"
              style={{ flex: 1, borderColor: 'var(--down)', color: 'var(--down)' }}
              onClick={() => editTicket((x) => withMid({ ...x, legs: [{ instrument: symbol, side: 'sell', ratio: 1 }] }))}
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
    <div className="panel grow" data-testid={testID}>
      <TicketHead env={c.status?.env} onClear={() => newTicket(emptyDraft())} />
      <div className="col scroll" style={{ flex: 1 }}>
        {d.legs.map((l, i) => (
          <LegRow
            key={l.instrument.symbol}
            index={i}
            single={single}
            disabled={locked}
            draft={d}
            onSide={(side) => set((x) => ({ ...x, legs: x.legs.map((y, j) => (j === i ? { ...y, side } : y)), limit: undefined, priceEffect: undefined }))}
            onRemove={() => set((x) => ({ ...x, legs: x.legs.filter((_, j) => j !== i), limit: undefined }))}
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
                    const v = Math.floor(num((e.target as HTMLInputElement).value) ?? 0)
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
              onChange={(t) => set((x) => withMid({ ...x, orderType: t, tif: t === 'Market' && x.tif.startsWith('GTC') ? 'Day' : x.tif }))}
            />
            {!single ? (
              <Seg<PriceEffect>
                value={d.priceEffect ?? netPrices(d)?.effect ?? 'Debit'}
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
                style={{ width: 130 }}
                value={d.gtdDate ?? ''}
                placeholder="YYYY-MM-DD"
                onChange={(e) => set((x) => ({ ...x, gtdDate: (e.target as HTMLInputElement).value }))}
              />
            ) : null}
          </div>
          {single && d.orderType !== 'Market' ? <Bracket draft={d} disabled={locked} onChange={set} /> : null}
        </div>

        <ReviewPanel />
      </div>

      <div className="col" style={{ padding: 10, gap: 8, borderTop: '1px solid var(--line)', backgroundColor: 'var(--panel)' }}>
        {gate.reason && phase.kind !== 'result' ? <Why text={gate.reason} /> : null}
        {phase.kind === 'reviewed' && phase.review.ok ? (
          <span className="row" style={{ gap: 14, fontSize: 12 }} data-testid="review-line">
            <span className="up lbl">Reviewed</span>
            <span>
              <span className="lbl">BP </span>
              {money(phase.review.buyingPowerChange)}
            </span>
            <span>
              <span className="lbl">Fees </span>
              {money(phase.review.fees)}
            </span>
            {phase.review.warnings.length ? <span className="accent">{phase.review.warnings.length} warning(s)</span> : null}
          </span>
        ) : null}
        {phase.kind === 'result' ? (
          <button type="button" className="btn" data-testid="ticket-new" onClick={() => newTicket(emptyDraft())}>
            New order
          </button>
        ) : canSend(phase) || phase.kind === 'sending' ? (
          <button
            type="button"
            data-testid="ticket-send"
            className={`sendBtn ${!gate.canTrade ? 'sendOff' : summary.startsWith('BUY') ? 'sendBuy' : 'sendSell'}`}
            disabled={!gate.canTrade || phase.kind === 'sending'}
            onClick={() => {
              haptic.tap('medium')
              void send()
            }}
          >
            <span data-testid="ticket-send-text">{phase.kind === 'reviewed' || phase.kind === 'sending' ? phase.summary : summary}</span>
            <span className="sendSub">{phase.kind === 'sending' ? 'Sending…' : gate.canTrade ? `Confirm with ${bio.name}` : 'Trading disabled'}</span>
          </button>
        ) : (
          <button
            type="button"
            className="btn btnPrimary"
            style={{ height: 48 }}
            data-testid="ticket-review"
            disabled={!gate.canPreview || phase.kind === 'reviewing'}
            onClick={() => {
              haptic.tap()
              void review()
            }}
          >
            {phase.kind === 'reviewing' ? 'Reviewing…' : `Review · ${summary}`}
          </button>
        )}
        {!gate.canPreview && gate.previewReason ? <Why text={gate.previewReason} /> : null}
      </div>
    </div>
  )
}

function nextWeek() {
  return new Date(Date.now() + 7 * 86400_000).toISOString().slice(0, 10)
}

function Why({ text }: { text: string }) {
  return (
    <span className="bannerWarn" style={{ fontSize: 12 }} data-testid="trade-disabled-reason">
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
        <span className="sym grow" style={{ fontSize: 13 }}>
          {l.ratio > 1 ? `${l.ratio}× ` : ''}
          {isOption(l.instrument.instrumentType) ? optionLabel(l.instrument.symbol) : l.instrument.symbol}
        </span>
        {!single ? (
          <button type="button" className="iconBtn" aria-label="Remove leg" disabled={disabled} onClick={onRemove}>
            ✕
          </button>
        ) : null}
      </div>
      <div className="row" style={{ gap: 14 }}>
        <span className={fresh ? '' : 'stale'} style={{ fontSize: 12 }}>
          <span className="lbl">bid </span>
          {px(q?.bid)}
        </span>
        <span className={fresh ? '' : 'stale'} style={{ fontSize: 12 }}>
          <span className="lbl">ask </span>
          {px(q?.ask)}
        </span>
        <span className={fresh ? '' : 'stale'} style={{ fontSize: 12 }}>
          <span className="lbl">last </span>
          {px(q?.last)}
        </span>
        {pos ? (
          <span className="accent" style={{ fontSize: 12 }}>
            pos {pos > 0 ? '+' : ''}
            {pos}
          </span>
        ) : null}
      </div>
    </div>
  )
}

function PriceFields({ draft, disabled, onChange }: { draft: TicketDraft; disabled: boolean; onChange: (fn: (x: TicketDraft) => TicketDraft) => void }) {
  const [, force] = useState(0)
  useEffect(() => quoteTick.subscribe(() => force((n) => (n + 1) % 1e6)), [])
  const n = netPrices(draft)
  const needsLimit = draft.orderType === 'Limit' || draft.orderType === 'Stop Limit'
  const needsStop = draft.orderType === 'Stop' || draft.orderType === 'Stop Limit'
  return (
    <div className="row" style={{ gap: 10, alignItems: 'flex-end' }}>
      {needsStop ? (
        <PriceInput label="Stop" value={draft.stop} disabled={disabled} testID="ticket-stop" onChange={(v) => onChange((x) => ({ ...x, stop: v }))} />
      ) : null}
      {needsLimit ? (
        <div className="col" style={{ flex: 2, gap: 6 }}>
          <PriceInput
            label={draft.legs.length > 1 ? 'Net limit' : 'Limit'}
            value={draft.limit}
            disabled={disabled}
            testID="ticket-limit"
            onChange={(v) => onChange((x) => ({ ...x, limit: v }))}
          />
          {n ? (
            <div className="row" style={{ gap: 6 }}>
              {(['bid', 'mid', 'ask'] as const).map((k) => (
                <button
                  key={k}
                  type="button"
                  className="chip"
                  style={{ flex: 1, justifyContent: 'center' }}
                  disabled={disabled || n[k] === undefined}
                  onClick={() => {
                    haptic.select()
                    onChange((x) => ({ ...x, limit: n[k] }))
                  }}
                >
                  {k.toUpperCase()} {px(n[k])}
                </button>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
      {draft.orderType === 'Market' ? <span className="muted" style={{ fontSize: 12 }}>Fills at the market. Single leg only.</span> : null}
    </div>
  )
}

function PriceInput({ label, value, disabled, onChange, testID }: { label: string; value?: number; disabled: boolean; onChange: (v: number | undefined) => void; testID: string }) {
  const [text, setText] = useState(value === undefined ? '' : String(value))
  useEffect(() => {
    if (num(text) !== value) setText(value === undefined ? '' : String(value))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value])
  return (
    <div className="field" style={{ flex: 1 }}>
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
          const t = (e.target as HTMLInputElement).value
          setText(t)
          onChange(num(t))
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
        <div className="row" style={{ gap: 10 }}>
          <PriceInput label="Take profit" value={draft.bracket?.takeProfit} disabled={disabled} testID="ticket-tp" onChange={(v) => onChange((x) => ({ ...x, bracket: { ...x.bracket, takeProfit: v } }))} />
          <PriceInput label="Stop loss" value={draft.bracket?.stopLoss} disabled={disabled} testID="ticket-sl" onChange={(v) => onChange((x) => ({ ...x, bracket: { ...x.bracket, stopLoss: v } }))} />
        </div>
      ) : null}
    </div>
  )
}

function ReviewPanel() {
  const p = useStore(ticketPhase)
  if (p.kind === 'editing') return <div className="section"><span className="muted" style={{ fontSize: 12 }}>Review shows the buying-power effect and fees before anything is sent.</span></div>
  if (p.kind === 'reviewing') return <div className="section"><span className="muted">Dry run…</span></div>
  if (p.kind === 'result')
    return (
      <div className="section" data-testid="ticket-result">
        <span className={`lbl ${p.outcome === 'accepted' ? 'up' : p.outcome === 'unknown' ? 'accent' : 'down'}`} data-testid="ticket-outcome">
          {p.outcome === 'accepted' ? 'Sent' : p.outcome === 'unknown' ? 'Outcome unknown' : 'Not sent'}
        </span>
        <span className="strong">{p.summary}</span>
        <span className="muted" style={{ fontSize: 12 }}>
          {p.message}
          {p.outcome === 'unknown' ? ' Check Orders before trying again.' : ''}
        </span>
      </div>
    )
  const r = p.kind === 'reviewed' ? p.review : p.reviewed.review
  return (
    <div className="section" data-testid="ticket-review-result">
      <span className={`lbl ${r.ok ? 'up' : 'down'}`}>{r.ok ? 'Review passed · not sent yet' : 'Review failed'}</span>
      <div className="row" style={{ gap: 18, flexWrap: 'wrap' }}>
        <Kv k="BP effect" v={money(r.buyingPowerChange)} />
        <Kv k="New BP" v={money(r.newBuyingPower)} />
        <Kv k="Fees" v={money(r.fees)} />
        {r.marginChange !== undefined ? <Kv k="Margin" v={money(r.marginChange)} /> : null}
      </div>
      {r.errors.map((e, i) => (
        <span key={`e${i}`} className="down" style={{ fontSize: 12 }}>
          {e.message}
        </span>
      ))}
      {r.warnings.map((w, i) => (
        <span key={`w${i}`} className="accent" style={{ fontSize: 12 }}>
          {w.message}
        </span>
      ))}
      <span className="faint" style={{ fontSize: 11 }}>
        Any change to the ticket cancels this review.
      </span>
    </div>
  )
}

function Kv({ k, v }: { k: string; v: string }) {
  return (
    <span className="col">
      <span className="lbl">{k}</span>
      <span className="strong" data-testid={`review-${k.toLowerCase().replace(/\s+/g, '-')}`}>
        {v}
      </span>
    </span>
  )
}


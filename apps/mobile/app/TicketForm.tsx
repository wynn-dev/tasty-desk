// The ticket while its order is written: side and size, the prices as three
// fields, how long it stands, and what there is room for below. The same prices
// are lines on the chart behind it (lib/draftLines.ts). Nothing here reviews.
import { isOption } from '@tasty-desk/core/symbols'
import type { OrderType, PriceEffect, TimeInForce } from '@tasty-desk/core/types'
import * as UI from 'one/ui'
import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import { account, positionQty } from '../lib/data'
import { mistakesIn } from '../lib/draftErrors'
import { gainAt } from '../lib/draftLines'
import { afterOrder, holdingWords, isClosing, legNames, rewardFor1, unitName } from '../lib/draftWords'
import { exactPx, money, pnl, px } from '../lib/format'
import { dateToDay, dayToDate, gtdDefault, gtdRange } from '../lib/gtd'
import { haptic } from '../lib/haptics'
import { closeHeld, useHeld } from '../lib/held'
import { tradable } from '../lib/openContract'
import { tail } from '../lib/orderFlow'
import { editTicket, selectTicketAccount } from '../lib/orders'
import { parsePrice, parseQuantity } from '../lib/priceText'
import { atPrice, effectOf, withMid } from '../lib/pricing'
import { useFresh, useQuote } from '../lib/quotes'
import { PLOT, type RiskRoom } from '../lib/riskFit'
import { SETTLING_WORDS, useSettling } from '../lib/settling'
import { editLegs, startFollowed } from '../lib/staging'
import { lastExit, priced } from '../lib/startDraft'
import { ui } from '../lib/state'
import { useStore } from '../lib/store'
import { useNetPrices } from '../lib/subs'
import { draftOf, dropLeg, flipLeg, priceIn, ratioLeg, standStill, typeExit, typePrice, withOrderType, type PriceField, type TicketDraft } from '../lib/ticket'
import { pt, useTextScale } from '../lib/textScale'
import { tickAt, ticks } from '../lib/ticks'
import { Seg } from './bits'
import { Glyph } from './Glyph'
import { PriceBox, tappedBeside } from './PriceBox'
import { Row } from './TicketParts'
import { TicketRisk } from './TicketRisk'

export type Edit = (fn: (x: TicketDraft) => TicketDraft) => void
/** The field the keyboard is up for. */
export type Typing = PriceField | 'quantity' | undefined

const TYPES: { id: OrderType; label: string }[] = [
  { id: 'Limit', label: 'Limit' },
  { id: 'Market', label: 'Market' },
  { id: 'Stop', label: 'Stop' },
  { id: 'Stop Limit', label: 'Stop limit' }
]
const DURATIONS: { id: TimeInForce; label: string }[] = [
  { id: 'Day', label: 'Good for the day' },
  { id: 'GTC', label: 'Until cancelled' },
  { id: 'Ext', label: 'Extended hours' },
  { id: 'GTC Ext', label: 'Extended until cancelled' },
  { id: 'GTD', label: 'Until a date' }
]

interface FormProps {
  draft: TicketDraft
  /** measured, so that the sheet is as tall as what matters most */
  first: RefObject<HTMLDivElement | null>
  /** what of a spread's risk there is room for in there, and what is around it */
  risk: RiskRoom
  riskBox: RefObject<HTMLDivElement | null>
  onTyping: (f: Typing) => void
  /** what is said above Review */
  after?: ReactNode
  /** Review, where it follows the fields */
  foot?: ReactNode
}

export function TicketForm({ draft: d, first, risk, riskBox, onTyping, after, foot }: FormProps) {
  const spread = d.legs.length > 1
  return (
    <>
      <div ref={first} className="tkPart">
        <HeldRow />
        {spread ? <Spread draft={d} onTyping={onTyping} /> : <Single draft={d} onTyping={onTyping} />}
        <DurationRow draft={d} />
        {spread && risk.figures ? <TicketRisk draft={d} plot={risk.plot} box={riskBox} /> : null}
        {after}
      </div>
      {foot}
      {d.legs.length ? <More draft={d} /> : null}
      {/* what has no room above is the last thing: out of view until somebody scrolls down to it */}
      {spread && !risk.plot ? (
        <div className="tkPart">
          <TicketRisk draft={d} plot={PLOT} bare={risk.figures} />
        </div>
      ) : null}
    </>
  )
}

/** From this text size on, side by side is too narrow. */
const LARGE = 1.3

/** What is held of it, and one tap that fills in the order for all of it. As high whatever it says. */
function HeldRow() {
  const held = useHeld()
  const size = useTextScale()
  if (!held) return null
  return (
    <div className="tkHeld">
      <span className="tkHeldQty" data-testid="ticket-held">
        {held.words}
      </span>
      {held.close ? (
        // made anew for another text size, so that its words can't keep the place they had in the old one
        <button
          key={size}
          type="button"
          className="tkHeldClose"
          data-testid="ticket-close-held"
          onClick={() => {
            haptic.select()
            closeHeld()
          }}
        >
          {held.close}
        </button>
      ) : held.says ? (
        <span className="tkNote" data-testid="ticket-held-says">
          {held.says}
        </span>
      ) : null}
    </div>
  )
}

// ------------------------------------------------------------------ one instrument

function Single({ draft: d, onTyping }: { draft: TicketDraft; onTyping: (f: Typing) => void }) {
  const [leg] = d.legs
  const { orderType: type } = d
  const wrong = mistakesIn(d, useStore(ticks))
  useStore(account)
  const noExits = !leg || type === 'Market' || (!d.bracket && isClosing(d, positionQty))
  const field = { draft: d, wrong, onTyping }
  // with large text a price has half a line, so that it is never cut
  const large = useTextScale() > LARGE
  const four = type === 'Stop Limit'
  return (
    <>
      <div className="tkTop">
        {leg ? <Side draft={d} /> : <Sides />}
        <Size draft={d} off={!leg} onTyping={onTyping} />
      </div>
      <div className={four ? 'tkFields tkIn2' : large ? 'tkFields tkIn2 tkFirst' : 'tkFields tkIn3'}>
        {!leg ? (
          <NoField label="Entry" under="Limit" />
        ) : type === 'Market' ? (
          <MarketField draft={d} />
        ) : (
          <>
            {type !== 'Limit' ? <PriceFieldBox {...field} field="stop" label="Trigger" tone="accent" testID="ticket-stop" under={<TypeMenu draft={d} />} /> : null}
            {type !== 'Stop' ? <PriceFieldBox {...field} field="limit" label={type === 'Limit' ? 'Entry' : 'Limit'} tone="accent" testID="ticket-limit" under={type === 'Limit' ? <TypeMenu draft={d} /> : null} /> : null}
          </>
        )}
        {noExits ? (
          <>
            <NoField label="Target" />
            <NoField label="Stop" />
          </>
        ) : (
          <>
            <PriceFieldBox {...field} field="takeProfit" label="Target" tone="up" testID="ticket-tp" />
            <PriceFieldBox {...field} field="stopLoss" label="Stop" tone="down" testID="ticket-sl" />
          </>
        )}
      </div>
    </>
  )
}

/** Buy or Sell, each in its colour once chosen. Turning an order round asks for its prices anew: they were for the other side. */
function Side({ draft: d }: { draft: TicketDraft }) {
  const { side } = d.legs[0]
  const turn = (to: 'buy' | 'sell') => () => {
    if (to === side) return
    haptic.select()
    editLegs((x) => (x.bracket ? priced(flipLeg(x, 0, to)) : withMid(flipLeg(x, 0, to))))
  }
  return (
    <div className="tkSides" role="radiogroup" data-testid="leg-side-0">
      <button type="button" role="radio" aria-checked={side === 'buy'} className={side === 'buy' ? 'tkSide tkBuy' : 'tkSide'} onClick={turn('buy')}>
        Buy
      </button>
      <button type="button" role="radio" aria-checked={side === 'sell'} className={side === 'sell' ? 'tkSide tkSell' : 'tkSide'} onClick={turn('sell')}>
        Sell
      </button>
    </div>
  )
}

/** Opened for an instrument and no side: both are offered, and choosing one starts the order. */
function Sides() {
  const contract = useStore(ui, (s) => s.contract)
  const symbol = useStore(ui, (s) => s.symbol)
  const positions = useStore(account, (a) => a?.positions)
  const offered = contract ? tradable(contract, positions) : symbol
  const start = (side: 'buy' | 'sell') => () => {
    if (!offered) return
    haptic.select()
    editLegs(() => withMid(draftOf([{ instrument: offered, side, ratio: 1 }])))
  }
  return (
    <div className="tkSides" role="radiogroup">
      <button type="button" role="radio" aria-checked={false} className="tkSide up" disabled={!offered} onClick={start('buy')} data-testid="ticket-buy-symbol">
        Buy
      </button>
      <button type="button" role="radio" aria-checked={false} className="tkSide down" disabled={!offered} onClick={start('sell')} data-testid="ticket-sell-symbol">
        Sell
      </button>
    </div>
  )
}

function Size({ draft: d, off, onTyping, unit }: { draft: TicketDraft; off?: boolean; onTyping: (f: Typing) => void; unit?: string }) {
  const by = (n: number) => () => {
    haptic.select()
    editTicket((x) => ({ ...x, quantity: Math.max(1, x.quantity + n) }))
  }
  const box = useRef<HTMLInputElement | null>(null)
  const text = String(d.quantity)
  return (
    <div className={unit ? 'tkSize tkSizeTall' : 'tkSize'}>
      <button type="button" className="tkStep" aria-label="Less" disabled={off || d.quantity <= 1} onClick={by(-1)}>
        <Glyph name="minus" size={15} tone="text" />
      </button>
      <div
        className="tkCount"
        onClick={() => {
          tappedBeside()
          box.current?.focus()
        }}
      >
        <input
          ref={box}
          className="tkCountIn"
          style={{ width: pt(Math.max(3, text.length) * 11.5 + 8), fontSize: pt(text.length > 5 ? 15 : 19) }}
          data-testid="ticket-qty"
          aria-label={off ? 'Quantity' : `Quantity, ${unitName(d, 2)}`}
          inputMode="numeric"
          disabled={off}
          value={text}
          onFocus={() => onTyping('quantity')}
          onChange={(e) => {
            const v = parseQuantity((e.target as HTMLInputElement).value)
            editTicket((x) => ({ ...x, quantity: v }))
          }}
        />
        {unit ? <span className="tkUnder">{unit}</span> : null}
      </div>
      <button type="button" className="tkStep" aria-label="More" disabled={off} onClick={by(1)}>
        <Glyph name="plus" size={15} tone="text" />
      </button>
    </div>
  )
}

// ------------------------------------------------------------------ the price fields

/** What a choice is now, and the system's menu of the others. */
function Pick<T extends string>({ value, label, options, onPick, testID, name, className = 'tkPick' }: { value: T; label?: string; options: readonly { id: T; label: string; off?: boolean }[]; onPick: (v: T) => void; testID: string; name: string; className?: string }) {
  const now = label ?? options.find((o) => o.id === value)?.label ?? value
  return (
    <UI.Menu.Root>
      <UI.Menu.Trigger className={className} aria-label={`${name}, ${now}`} data-testid={testID}>
        <span>{now}</span>
        <Glyph name="chevron.up.chevron.down" size={9} box={12} />
      </UI.Menu.Trigger>
      <UI.Menu.Popup>
        <UI.Menu.RadioGroup
          value={value}
          onValueChange={(v: string) => {
            if (v === value) return
            haptic.select()
            onPick(v as T)
          }}
        >
          {options.map((o) => (
            <UI.Menu.RadioItem key={o.id} value={o.id} disabled={o.off}>
              {o.label}
            </UI.Menu.RadioItem>
          ))}
        </UI.Menu.RadioGroup>
      </UI.Menu.Popup>
    </UI.Menu.Root>
  )
}

const pickType = (t: OrderType) => editTicket((x) => withMid(withOrderType(x, t)))
const TypeMenu = ({ draft: d }: { draft: TicketDraft }) => <Pick value={d.orderType} options={TYPES} onPick={pickType} testID="ticket-type" name="Order type" className="tkPick tkPickIn" />

/** A label over its value, and one line that is always there: what it comes to, or what is wrong with it. */
function Field({ label, tone, under, wrong, on, children }: { label: string; tone?: string; under?: ReactNode; wrong?: string; on?: boolean; children: ReactNode }) {
  return (
    <div className={on ? 'tkField tkFieldOn' : 'tkField'}>
      <div>{children}</div>
      <span className={`tkLabel ${tone ?? 'muted'}`}>{label}</span>
      <div className="tkFoot">{wrong ? <span className="tkUnder down">{wrong}</span> : typeof under === 'string' ? <span className="tkUnder">{under}</span> : under}</div>
    </div>
  )
}

const NoField = ({ label, under }: { label: string; under?: string }) => (
  <div className="tkField tkNone">
    <span className="tkValue">–</span>
    <span className="tkLabel">{label}</span>
    {under ? (
      <div className="tkFoot">
        <span className="tkUnder">{under}</span>
      </div>
    ) : null}
  </div>
)

/** It has no price of its own: what the other side of the market asks for now stands there, as about what it will be. */
function MarketField({ draft: d }: { draft: TicketDraft }) {
  const [{ side, instrument }] = d.legs
  const q = useQuote(instrument.streamerSymbol)
  const fresh = useFresh(instrument.streamerSymbol)
  const at = fresh ? (side === 'buy' ? q?.ask : q?.bid) : undefined
  return (
    <Field label="Entry" tone="accent" under={<TypeMenu draft={d} />} on>
      <span className="tkValue muted">{at === undefined ? 'Market' : `≈ ${px(at)}`}</span>
    </Field>
  )
}

/** A long price draws in, so that all its digits are there. */
const sizeOf = (text: string) => pt(text.length > 9 ? 14 : text.length > 7 ? 17 : 21)

/** The field always says what the draft has, a refused price included. Only typing writes to the draft. */
function PriceFieldBox({
  draft: d,
  field,
  label,
  tone,
  testID,
  under,
  wrong,
  onTyping
}: {
  draft: TicketDraft
  field: PriceField
  label: string
  tone: string
  testID: string
  under?: ReactNode
  wrong: Partial<Record<PriceField, string>>
  onTyping: (f: Typing) => void
}) {
  const { value, text: said } = priceIn(d, field)
  const [text, setText] = useState(said)
  const [here, setHere] = useState(false)
  const table = useStore(ticks) // learnt by `useNetPrices`, beside every price box
  // a spread's price steps are those of its first leg
  const read = (t: string) => parsePrice(t, (p) => tickAt(d.legs[0].instrument, p, table))
  // in the same render, not after it: a field that is opened must not get its text late
  const [last, setLast] = useState({ value, said })
  if (!Object.is(last.value, value) || last.said !== said) {
    setLast({ value, said })
    // "1." stays while it is typed: it reads as the draft's 1
    if (Number.isNaN(value) ? text !== said : !Object.is(read(text), value)) setText(said)
  }
  const exit = field === 'takeProfit' || field === 'stopLoss' ? field : undefined
  const gain = exit && gainAt(d, value)
  // from the first touch the prices are the person's: nothing moves under the finger or the caret
  const still = () => editTicket(standStill)
  const open = () => {
    // an exit that is added starts as far away as the last one was
    if (exit && value === undefined) editTicket((x) => (x.bracket?.[exit] === undefined ? typeExit(x, exit, '', lastExit(x, exit)) : x))
  }
  return (
    <Field label={label} tone={tone} wrong={wrong[field]} under={under ?? (gain === undefined ? undefined : pnl(gain, 0))} on={here || !exit}>
      <PriceBox
        value={text}
        label={label}
        testID={testID}
        className="tkInput"
        style={{ fontSize: sizeOf(text) }}
        placeholder={exit ? 'Add' : 'Price'}
        onFocus={() => {
          setHere(true)
          onTyping(field)
          still()
          open()
        }}
        onBlur={() => setHere(false)}
        onTouch={still}
        onOpen={open}
        onChange={(t) => {
          setText(t)
          const v = read(t)
          editTicket((x) => (exit ? typeExit(x, exit, t, v) : typePrice(x, field, t, v)))
        }}
      />
    </Field>
  )
}

/** The market's own prices, one tap each. `mid` is off while it falls between two price steps. */
export function MarketPrices({ draft: d, testID }: { draft: TicketDraft; testID: string }) {
  const n = useNetPrices(d)
  const spread = d.legs.length > 1
  return (
    <div className="tkChips">
      {(['bid', 'mid', 'ask'] as const).map((k) => (
        <button
          key={k}
          type="button"
          className="tkChip"
          data-testid={`${testID}-${k}`}
          disabled={!n || (k === 'mid' && !n.onTick)}
          onClick={() => {
            if (!n) return
            haptic.select()
            editTicket((x) => atPrice(x, n[k]))
          }}
        >
          <span className="muted">{k === 'bid' ? 'Bid' : k === 'mid' ? 'Mid' : 'Ask'}</span>
          <span>{n ? `${exactPx(n[k].price)}${spread ? (n[k].effect === 'Credit' ? ' cr' : ' db') : ''}` : '–'}</span>
        </button>
      ))}
    </div>
  )
}

// ------------------------------------------------------------------ several legs

function Spread({ draft: d, onTyping }: { draft: TicketDraft; onTyping: (f: Typing) => void }) {
  const wrong = mistakesIn(d, useStore(ticks))
  const effect = effectOf(d)
  return (
    <>
      <div className="tkLegs">
        {d.legs.map((l, i) => (
          <LegRow key={l.instrument.symbol} draft={d} index={i} />
        ))}
      </div>
      <div className="tkFields tkIn2">
        <PriceFieldBox
          draft={d}
          field="limit"
          label="Net price"
          tone="accent"
          testID="ticket-limit"
          wrong={wrong}
          onTyping={onTyping}
          under={
            <Pick<PriceEffect>
              value={effect}
              options={[
                { id: 'Credit', label: 'Credit' },
                { id: 'Debit', label: 'Debit' }
              ]}
              onPick={(e) => editTicket((x) => ({ ...standStill(x), priceEffect: e }))}
              testID="ticket-effect"
              name="Credit or debit"
              className="tkPick tkPickIn"
            />
          }
        />
        <Size draft={d} onTyping={onTyping} unit={unitName(d, d.quantity)} />
      </div>
    </>
  )
}

function LegRow({ draft, index }: { draft: TicketDraft; index: number }) {
  const l = draft.legs[index]
  const { streamerSymbol, symbol } = l.instrument
  const q = useQuote(streamerSymbol)
  const fresh = useFresh(streamerSymbol)
  useStore(account)
  const held = positionQty(symbol)
  const other = l.side === 'buy' ? 'sell' : 'buy'
  const name = legNames(draft.legs)[index]
  return (
    <UI.Menu.Root>
      <UI.Menu.Trigger className="tkLeg" aria-label={`${l.side === 'buy' ? 'Buy' : 'Sell'} ${l.ratio} ${name}`} data-testid={`leg-side-${index}`}>
        <span className={l.side === 'buy' ? 'tkTag tkBuy' : 'tkTag tkSell'}>{l.side === 'buy' ? 'Buy' : 'Sell'}</span>
        <span className="tkLegName">
          {l.ratio} {name}
        </span>
        {held ? <span className="tkUnder">{`Holding ${holdingWords({ quantity: held })}`}</span> : null}
        <span className="grow" />
        <span className={fresh ? 'tkLegPx' : 'tkLegPx stale'}>
          <span className={l.side === 'sell' || !fresh ? '' : 'muted'}>{px(q?.bid)}</span>
          <span className={l.side === 'buy' || !fresh ? '' : 'muted'}>{px(q?.ask)}</span>
        </span>
      </UI.Menu.Trigger>
      <UI.Menu.Popup>
        <UI.Menu.Item onClick={() => editLegs((x) => withMid(flipLeg(x, index, other)))}>{`Switch to ${other === 'buy' ? 'Buy' : 'Sell'}`}</UI.Menu.Item>
        <UI.Menu.RadioGroup value={String(l.ratio)} onValueChange={(v: string) => editLegs((x) => withMid(ratioLeg(x, index, Number(v))))}>
          {[1, 2, 3, 4].map((n) => (
            <UI.Menu.RadioItem key={n} value={String(n)}>{`${n} in each spread`}</UI.Menu.RadioItem>
          ))}
        </UI.Menu.RadioGroup>
        <UI.Menu.Item destructive onClick={() => editLegs((x) => withMid(dropLeg(x, index)))}>
          Remove
        </UI.Menu.Item>
      </UI.Menu.Popup>
    </UI.Menu.Root>
  )
}

// ------------------------------------------------------------------ how long, and for whom

function DurationRow({ draft: d }: { draft: TicketDraft }) {
  const accounts = useStore(account, (a) => a?.accounts)
  const reward = rewardFor1(d)
  const market = d.orderType === 'Market'
  return (
    <div className="tkRow tkTerms">
      <Pick
        value={d.tif}
        label={d.tif === 'GTD' ? 'Until' : undefined}
        options={DURATIONS.map((t) => ({ ...t, off: market && t.id.startsWith('GTC') }))}
        onPick={(tif) => editTicket((x) => ({ ...x, tif, gtdDate: undefined }))}
        testID="ticket-tif"
        name="How long it stands"
      />
      {d.tif === 'GTD' ? <GtdDate draft={d} /> : null}
      <span className="grow" />
      {accounts && accounts.length > 1 ? <AccountMenu /> : reward && d.tif !== 'GTD' ? <span className="tkNote">{`Risk 1, reward ${reward}`}</span> : null}
    </div>
  )
}

function AccountMenu() {
  const a = useStore(account)
  if (!a?.accountNumber) return null
  return (
    <Pick
      value={a.accountNumber}
      label={tail(a.accountNumber)}
      options={a.accounts.map((x) => ({ id: x.accountNumber, label: `${x.nickname || 'Account'} ${tail(x.accountNumber)}` }))}
      onPick={selectTicketAccount}
      testID="ticket-account"
      name="Account"
    />
  )
}

/** The last day the order is good for, from the system's own picker: no day past the options' expiration can be picked. */
function GtdDate({ draft }: { draft: TicketDraft }) {
  const { min, max } = gtdRange(draft)
  const day = draft.gtdDate ?? gtdDefault(draft)
  return (
    <UI.DateField
      type="date"
      aria-label="Good till date"
      data-testid="ticket-gtd"
      value={dayToDate(day)}
      min={dayToDate(day < min ? day : min)}
      max={max ? dayToDate(max) : undefined}
      onValueChange={(v) => v && editTicket((x) => ({ ...x, gtdDate: dateToDay(v) }))}
    />
  )
}

// ------------------------------------------------------------------ where there is room for more

function More({ draft: d }: { draft: TicketDraft }) {
  const a = useStore(account)
  const single = d.legs.length === 1
  const { symbol } = d.legs[0].instrument
  const settling = useSettling(symbol)
  const option = d.legs.some((l) => isOption(l.instrument.instrumentType) || l.instrument.instrumentType === 'Future')
  const left = option ? a?.balances?.derivativeBp : a?.balances?.equityBp
  const reward = rewardFor1(d)
  const position = a?.positions.find((p) => p.symbol === symbol)
  const held = { quantity: positionQty(symbol), at: position?.averageOpenPrice }
  const entry = d.orderType === 'Market' ? undefined : (d.limit ?? d.stop)
  const real = (v: number) => Number.isFinite(v) && v > 0
  return (
    <div className="tkPart tkMore">
      {single ? <Seg<OrderType> value={d.orderType} testID="ticket-type-switch" options={TYPES} onChange={pickType} /> : null}
      {d.orderType === 'Limit' || d.orderType === 'Stop Limit' ? <MarketPrices draft={d} testID="ticket" /> : null}
      <div className="tkRows">
        <Row k="Buying power left" v={money(left, 0)} />
        {single ? (
          <>
            <Row k="Position" v={settling ? SETTLING_WORDS[settling] : holdingWords(held)} cls={settling || position?.stale ? 'stale' : ''} />
            {real(d.quantity) && !settling ? <Row k="After this order" v={holdingWords(afterOrder(held, d.legs[0].side, d.quantity * d.legs[0].ratio, entry !== undefined && real(entry) ? entry : undefined))} /> : null}
          </>
        ) : null}
        {reward && a && a.accounts.length > 1 ? <Row k="Risk and reward" v={`1 to ${reward}`} /> : null}
        {a?.accountNumber ? <Row k="Account" v={tail(a.accountNumber)} /> : null}
      </div>
      <button
        type="button"
        className="tkQuiet"
        data-testid="ticket-clear"
        onClick={() => {
          haptic.select()
          startFollowed()
        }}
      >
        Start over
      </button>
    </div>
  )
}

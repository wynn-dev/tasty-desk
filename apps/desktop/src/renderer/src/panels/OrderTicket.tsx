import { Fragment, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { flushSync } from 'react-dom'
import { isBuy, needsWhole, resolveAction, roundToTick, stepPrice, tickFor, tooSmall } from '@shared/orders'
import { isOption, nameOf, nameOfSymbol } from '@shared/symbols'
import { exitResult, type ExitResult } from '@tasty-desk/core/brackets'
import { changedExits, changedLine } from '@tasty-desk/core/changed'
import { isDone, isUnconfirmed, orderStatus } from '@tasty-desk/core/orderStatus'
import { describeRequest, orderPrice, partsOf, plainWords, priceText } from '@tasty-desk/core/orderWords'
import { commonMultiplier, midNet, naturalNet, spreadUnits, strictMid } from '@tasty-desk/core/pricing'
import { startSize, type UsualSizes } from '@tasty-desk/core/usualSize'
import { commaRefused, parsePrice, parseWhole, plainNumber, plainText, USE_POINT } from '@tasty-desk/core/typed'
import { resultVerdict } from '@shared/results'
import { intentTerms } from '@shared/terms'
import type {
  BracketRequest,
  Instrument,
  LegAction,
  OrderIntent,
  OrderRequest,
  OrderType,
  PriceEffect,
  Quote,
  TimeInForce
} from '@shared/types'
import { copyItem, watchItem } from '../actions'
import { tasty } from '../api'
import { ActButton } from '../components/ActButton'
import { cleanError, Empty, Icon, LinkPicker, Seg, SymbolInput, Toolbar } from '../components/common'
import { useRowMenu, type BuildMenu } from '../components/ContextMenu'
import { NumberField } from '../components/NumberField'
import { fmtExact, fmtMoney, fmtPct, fmtPrice, fmtSigned, fmtTimeET, priceDecimals, signClass } from '../format'
import { newestPick, onStage, positionQty, positionStale, putIntent, setLinked, useAccount, useDraft, useFreshness, useHold, useIntents, useLacks, useLinked, useOffline, useSettings, useStatus, useStop, useUpdates, intentsBox, resultsBox, statusBox } from '../store/app'
import { ticketLegs } from '../stagedLegs'
import { getLiveQuote, useQuote, useThrottledQuotes } from '../store/quotes'
import { rememberSize, usualSizes } from '../store/usualSize'
import { BROKER_NAME } from '../orders'
import type { PanelProps } from './types'

interface TicketLeg {
  instrument: Instrument
  side: 'buy' | 'sell'
  /** 0 while its box holds no whole number */
  ratio: number
  /** what is typed in its box, where that is not simply the ratio */
  ratioText?: string
  /** user override of the computed action */
  action?: LegAction
}

const TIFS: TimeInForce[] = ['Day', 'GTC', 'GTD', 'Ext', 'GTC Ext', 'Ext Overnight', 'GTC Ext Overnight', 'IOC']
const TYPES: OrderType[] = ['Limit', 'Market', 'Stop', 'Stop Limit']

function legAction(l: TicketLeg, single: boolean): LegAction {
  // An override the select does not offer (a future's "Sell to Open" once it is the only leg) does not count.
  if (l.action && legActions(l, single).includes(l.action)) return l.action
  return resolveAction(l.side, l.instrument.instrumentType, positionQty(l.instrument.symbol), single)
}

function legActions(leg: TicketLeg, single: boolean): LegAction[] {
  return leg.instrument.instrumentType === 'Future' && single
    ? ['Buy', 'Sell']
    : ['Buy to Open', 'Buy to Close', 'Sell to Open', 'Sell to Close']
}

const enterValid = (text: string, what: string) => (commaRefused(text) ? USE_POINT : `Enter a valid ${what}`)
/** A quote as field text, without binary noise (504.15000000000003 is 504.15). */
const quoteText = (v: number) => priceText(Number(v.toPrecision(12)))
/** The same where a quote is shown, with every decimal it has: a click on Bid fills in the price it says. */
const shownQuote = (v: number | undefined) => fmtPrice(v, v === undefined ? 2 : priceDecimals(v, 8))

function ActionSelect({ leg, single = true, onChange }: { leg: TicketLeg; single?: boolean; onChange: (l: TicketLeg) => void }) {
  const action = legAction(leg, single)
  return (
    <select
      className={isBuy(action) ? 'buy' : 'sell'}
      value={action}
      onChange={(e) => {
        const a = e.target.value as LegAction
        onChange({ ...leg, action: a, side: isBuy(a) ? 'buy' : 'sell' })
      }}
    >
      {legActions(leg, single).map((a) => (
        <option key={a}>{a}</option>
      ))}
    </select>
  )
}

/** What can be done with a contract in the ticket. Showing another symbol in the linked panels would start another order here. */
const legMenu = (leg: TicketLeg, onRemove?: () => void): BuildMenu => {
  const { symbol, instrumentType } = leg.instrument
  return () => ({
    title: nameOf(symbol, instrumentType),
    detail: 'in the ticket',
    items: [watchItem(leg.instrument), copyItem(symbol), 'line', onRemove && { label: 'Remove leg', act: onRemove }]
  })
}

function LegRow({ leg, onChange, onRemove }: { leg: TicketLeg; single: boolean; onChange: (l: TicketLeg) => void; onRemove?: () => void }) {
  const q = useQuote(leg.instrument.streamerSymbol)
  const onMenu = useRowMenu(legMenu(leg, onRemove), 'This leg is no longer in the ticket.')
  return (
    <tr onContextMenu={onMenu}>
      <td>
        <ActionSelect leg={leg} single={false} onChange={onChange} />
      </td>
      <td className="num">
        <NumberField
          className="inline-num"
          aria-label={`Ratio of ${nameOf(leg.instrument.symbol, leg.instrument.instrumentType)}`}
          whole
          text={leg.ratioText ?? String(leg.ratio)}
          bad={!leg.ratio}
          onText={(ratioText) => onChange({ ...leg, ratio: parseWhole(ratioText), ratioText })}
          onStep={(dir) => onChange({ ...leg, ratio: Math.max(1, leg.ratio + dir), ratioText: undefined })}
        />
      </td>
      <td className="sym" title={leg.instrument.symbol}>
        {nameOf(leg.instrument.symbol, leg.instrument.instrumentType)}
      </td>
      <td className="num">
        {shownQuote(q?.bid)} × {shownQuote(q?.ask)}
      </td>
      <td className="num muted">{q?.delta !== undefined ? q.delta.toFixed(2) : ''}</td>
      <td className="actions">
        {onRemove && (
          <button className="icon" onClick={onRemove} aria-label="Remove leg" title="Remove leg">
            <Icon name="close" />
          </button>
        )}
      </td>
    </tr>
  )
}

const NBSP = '\u00a0'
/** What an exit makes or loses if it fills at its price: "+$2,000 · 7.1%". A stop, once triggered, fills at the market: "about". */
function ExitWorth({ id, worth, about }: { id?: string; worth?: ExitResult; about: boolean }) {
  if (!worth) return null
  const { dollars, part } = worth
  const pct = Math.abs(part) * 100
  return (
    <span id={id} className={`exit-worth ${signClass(dollars)}`} title={`Against the entry price, before fees${about ? '. A stop fills at the market once triggered: it can be a worse price' : ''}`}>
      {`${about ? 'about ' : ''}${dollars > 0 ? '+' : ''}${fmtMoney(dollars).replace(/\.00$/, '')}`.replaceAll(' ', NBSP)} ·{NBSP}
      {pct.toFixed(pct < 1 ? 2 : 1)}%
    </span>
  )
}

/** Level-1 quote header for a single-instrument ticket. */
function QuoteStrip({ leg, position, stale }: { leg: TicketLeg; position: number; stale: boolean }) {
  const q = useQuote(leg.instrument.streamerSymbol)
  const inst = leg.instrument
  const name = nameOf(inst.symbol, inst.instrumentType)
  const pct = q?.last !== undefined && q.change !== undefined && q.last - q.change !== 0 ? q.change / (q.last - q.change) : undefined
  const dir = (q?.change ?? 0) > 0 ? 'up' : (q?.change ?? 0) < 0 ? 'down' : ''
  // A trade can have more decimals than any price of its market (an average, a model's): it is shown with those of its quote.
  const decimals = Math.max(...[tickFor(inst, q?.last ?? 0), q?.bid ?? 0, q?.ask ?? 0].map((v) => priceDecimals(v, 8)))
  const [bid, ask, last] = [shownQuote(q?.bid), shownQuote(q?.ask), fmtPrice(q?.last, decimals)]
  const held = `${position > 0 ? '+' : ''}${position}`
  const onMenu = useRowMenu(legMenu(leg), 'The ticket now has another order.')
  return (
    <div className="quote-strip legs" onContextMenu={onMenu} style={{ '--chars': Math.max(...[bid, ask, last, held].map((s) => s.length)) } as CSSProperties}>
      <div className="qs-name">
        <b>{name}</b>
        <span className="muted">{inst.description ?? inst.instrumentType}</span>
      </div>
      <div className="qs-cell">
        <span>Bid</span>
        <b title={bid}>{bid}</b>
        <em>{q?.bidSize !== undefined ? `× ${q.bidSize}` : ''}</em>
      </div>
      <div className="qs-cell">
        <span>Ask</span>
        <b title={ask}>{ask}</b>
        <em>{q?.askSize !== undefined ? `× ${q.askSize}` : ''}</em>
      </div>
      <div className="qs-cell">
        <span>Last</span>
        <b title={last}>{last}</b>
        <em className={dir}>{q?.change !== undefined ? `${fmtSigned(q.change)}${pct !== undefined ? ` (${fmtPct(pct)})` : ''}` : ''}</em>
      </div>
      <div className="qs-cell">
        <span>Position</span>
        <b className={`${position > 0 ? 'up' : position < 0 ? 'down' : 'muted'}${stale ? ' not-current' : ''}`} title={stale ? `${held}, not current: being read again` : held}>{held}</b>
        <em>{q?.delta !== undefined ? `Δ ${q.delta.toFixed(2)}` : ''}</em>
      </div>
    </div>
  )
}

/**
 * The ticket is an explicit state machine:
 *   editing → reviewing → reviewed (the server's frozen request) → sending → outcome
 * Any edit (fields, legs, price, account, linked symbol, auto price or auto
 * action) moves back to editing; a review that comes back after an edit is
 * ignored. Send submits the reviewed intent by id: the server sends exactly
 * what it froze, at most once.
 *
 * Once something was sent, the draft is LATCHED in `outcome` (whatever the
 * outcome, including unknown): it cannot be reviewed or sent again until the
 * user picks "New order" or changes the order (finding H1).
 *
 * Keyboard (finding C2): buttons keep their native activation (Enter on a
 * focused "Edit order" edits). Plain Enter in the quantity/price/stop fields
 * reviews and never sends; ⌘↵ (Ctrl+Enter) sends a reviewed order.
 */
type Phase =
  | { kind: 'editing' }
  /** `send`: a quick send, which may go out: busy until its answer, whatever is edited meanwhile */
  | { kind: 'reviewing'; token: number; key: string; send: boolean }
  | { kind: 'reviewed'; key: string; intent: OrderIntent }
  | { kind: 'sending'; key: string; intent: OrderIntent }
  | { kind: 'outcome'; intentId: string; error?: string; key?: string; sent?: boolean }

/** Stable key of everything that would go into the order. */
function draftKey(v: unknown): string {
  return JSON.stringify(v, (_k, x) => (typeof x === 'number' && !Number.isFinite(x) ? String(x) : x))
}

const DIFFERS = 'Not sent: the order differs from what the button said. Check it, then press Send.'

const OUTCOME_TEXT: Record<string, string> = {
  pending: 'Sending…',
  accepted: 'Sent',
  rejected: 'Rejected',
  refused: 'Not sent',
  expired: 'Review expired: review again',
  denied: 'Not sent',
  unknown: 'Outcome unknown: still being checked (it will not be resent)',
  settled: 'Cancel outcome unknown, but the order is done',
  reviewed: 'Reviewed'
}

const NOT_SENT = 'This order was not sent.'

/** Whether a latched order went out, from its record. */
function sentText(i: OrderIntent): string {
  switch (i.outcome) {
    case 'accepted':
    case 'settled':
      return 'This order was sent.'
    case 'rejected':
      return 'This order was sent and rejected.'
    case 'pending':
      return 'This order is being sent.'
    case 'unknown':
      return 'It is not known whether this order was sent.'
    default:
      return NOT_SENT
  }
}

export function OrderTicket({ params, update, setTitle }: PanelProps) {
  const linked = useLinked(params.link)
  const settings = useSettings()
  const status = useStatus()
  const account = useAccount()
  const intents = useIntents()
  const [legs, setLegs] = useState<TicketLeg[]>([])
  const [qtyText, setQtyText] = useState('1')
  /**
   * The usual sizes as this draft began, while the quantity is still the
   * ticket's suggestion: null for good once it was typed, stepped, staged with
   * the order, or reviewed. A size remembered later is for later drafts.
   */
  const [usual, setUsual] = useState<UsualSizes | null>(null)
  const [sizeFrom, setSizeFrom] = useState<'last' | 'held' | undefined>()
  const [orderType, setOrderType] = useState<OrderType>('Limit')
  const [tif, setTif] = useState<TimeInForce>('Day')
  const [gtcDate, setGtcDate] = useState('')
  const [price, setPrice] = useState('')
  const [stop, setStop] = useState('')
  const [effect, setEffect] = useState<PriceEffect | undefined>()
  const [bracket, setBracket] = useState(false)
  const [tp, setTp] = useState('')
  const [sl, setSl] = useState('')
  const [phase, setPhase] = useState<Phase>({ kind: 'editing' })
  const reviewSeq = useRef(0)
  /** live account data (not the startup cache): nothing is reviewed or derived without it (H3) */
  const dataLive = useFreshness().live
  /** a draft staged from a position (Close): dropped when that position changes or goes stale */
  const [closeSrc, setCloseSrc] = useState<{ positionKey: string; quantity: number } | null>(null)
  /** the newest pick of the link group when another panel put this order here */
  const [stagedAt, setStagedAt] = useState<string | null>(null)
  /** counts the drafts started, so the symbol picker knows when a newer one is shown */
  const [drafts, setDrafts] = useState(0)
  /** An explicit first leg after a send can match the sent order down to the price. */
  const [legDraft, setLegDraft] = useState(0)
  const [notice, setNotice] = useState<string | null>(null)
  /** synchronous locks: a second Enter/click before React re-renders cannot review or send again */
  const sendLock = useRef(false)
  const reviewLock = useRef(false)
  /** quick send (simulator/sandbox): one stable operation id per frozen draft until it is answered, so a retry can never send twice */
  const quickOp = useRef<{ key: string; id: string } | null>(null)

  /** Prices belong to exactly these legs: other legs start without any. */
  const clearPrices = () => {
    setOrderType('Limit')
    setPrice('')
    setStop('')
    setEffect(undefined)
    setBracket(false)
    setTp('')
    setSl('')
  }
  /** The quantity is what the trader made it. */
  const ownQty = (text: string) => {
    setUsual(null)
    setQtyText(text)
  }
  /** A new order: nothing of the previous one (side, prices, time in force) carries over. Without a `quantity` it starts at the usual size. */
  const startDraft = (next: TicketLeg[], quantity?: number) => {
    clearPrices()
    setTif('Day')
    setGtcDate('')
    ownQty(plainText(quantity ?? 1))
    if (quantity === undefined) setUsual(usualSizes(statusBox.get()?.env))
    setLegs(next)
    setCloseSrc(null)
    setStagedAt(null)
    setDrafts((n) => n + 1)
  }

  const single = legs.length === 1
  const wholeQty = !single || needsWhole(legs[0].instrument.instrumentType)
  const typedQty = plainNumber(qtyText)
  /** why there is no quantity: it is never guessed */
  const badQty = typedQty === undefined ? 'Enter a quantity' : !(Number.isFinite(typedQty) && typedQty > 0) ? 'Enter a valid quantity' : wholeQty && !Number.isInteger(typedQty) ? 'Enter a whole quantity' : undefined
  const qty = badQty ? 0 : typedQty!
  /** on its way: only its answer says what came of it */
  const goingOut = phase.kind === 'sending' || (phase.kind === 'reviewing' && phase.send)
  /**
   * The ticket's newest symbol lookup. Its draft starts at once with a stand-in
   * instrument, so what is chosen meanwhile is simply in the draft. The answer
   * replaces exactly that stand-in: if the draft is another one by now, nothing.
   */
  const [asked, setAsked] = useState<{ standIn: Instrument; picker: { initial: string; selection: string }; error?: string; newerPick?: boolean } | null>(null)
  const standIn = useRef<Instrument | null>(null)
  /** set while the draft has no instrument yet (or the lookup failed): no quote, no review */
  const lookup = asked && legs[0]?.instrument === asked.standIn ? asked : undefined
  const acct = account.accountNumber ?? account.selected
  /** how much each leg would close of what this account holds now: 0 where it opens */
  const closing = legs.map((l) => {
    const [action, held] = [legAction(l, single), positionQty(l.instrument.symbol)]
    return action.endsWith('to Open') ? 0 : Math.max(0, isBuy(action) ? -held : held)
  })
  /** an order filled in one of those: it is less, or more, any moment */
  const closingOld = legs.some((l, i) => closing[i] > 0 && positionStale(l.instrument.symbol))
  const holding = { acct, closing, old: closingOld }
  const holdingKey = JSON.stringify(holding)
  /** What it was, in front of a notice that it is another now. */
  const holdingChanged = (was: typeof holding) =>
    was.acct !== acct ? 'The account changed' : `Your ${legs.filter((_, i) => was.closing[i] !== closing[i] || (closing[i] > 0 && closingOld)).map((l) => nameOfSymbol(l.instrument.symbol)).join(', ')} position changed`
  /** the notice that says a quantity, and that quantity */
  const saidSize = useRef<{ text: string; qty: string } | null>(null)
  /** what the suggested size was last worked out from */
  const sized = useRef<{ legs: TicketLeg[]; usual: UsualSizes; holding: typeof holding } | null>(null)
  // Follows the draft's own legs and sides, and what this account holds of them; never another ticket's order.
  useLayoutEffect(() => {
    if (!usual || !legs.length) return
    const was = sized.current?.legs === legs && sized.current.usual === usual ? sized.current.holding : undefined
    // the same draft goes on with the old size until the new holding is known
    if (was && (!dataLive || closingOld)) return
    sized.current = { legs, usual, holding }
    // What the symbol is, and so its size, is not known before the answer.
    if (lookup && Object.keys(usual).length) return (setQtyText(''), setSizeFrom(undefined))
    const { size, from } = startSize(legs.map((l, i) => ({ symbol: l.instrument.symbol, instrumentType: l.instrument.instrumentType, ratio: l.ratio, held: closing[i] })), usual)
    if (was && plainText(size) !== qtyText) {
      saidSize.current = { text: `${holdingChanged(was)}: the quantity is now ${plainText(size)}.`, qty: plainText(size) }
      setNotice(saidSize.current.text)
    }
    setQtyText(plainText(size))
    setSizeFrom(from)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [legs, usual, holdingKey, dataLive])
  // Another quantity since, by an edit or another side: that notice is no longer true.
  useEffect(() => {
    const said = saidSize.current
    if (!said || said.qty === qtyText) return
    saidSize.current = null
    setNotice((n) => (n === said.text ? null : n))
  }, [qtyText])
  const staged = legs[0]?.instrument
  // Panels like Positions/Watchlist stage bare instruments; fetch the full one
  // (tick table, multiplier) so prices snap to valid increments.
  const [full, setFull] = useState<Instrument | undefined>()
  const needsLookup = !!staged && !lookup && !staged.tickSizes && !staged.tickSize
  useEffect(() => {
    if (!staged || !needsLookup) return
    let live = true
    tasty
      .resolve(staged.symbol)
      .then((i) => live && i.symbol === staged.symbol && setFull(i))
      .catch(() => {})
    return () => {
      live = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [staged?.symbol, needsLookup])
  const first: Instrument | undefined =
    staged && needsLookup && full?.symbol === staged.symbol
      ? { ...staged, tickSizes: full.tickSizes, tickSize: full.tickSize, multiplier: staged.multiplier ?? full.multiplier }
      : staged
  /** A panel may not know the quote symbol yet: then it is the one looked up. */
  const quoted = (l: TicketLeg): TicketLeg =>
    !lookup && !l.instrument.streamerSymbol && full?.symbol === l.instrument.symbol ? { ...l, instrument: { ...l.instrument, streamerSymbol: full.streamerSymbol } } : l

  useEffect(() => setTitle(first ? `Ticket · ${nameOfSymbol(first.symbol)}${legs.length > 1 ? ` +${legs.length - 1}` : ''}` : 'Order Ticket'), [first?.symbol, legs.length, setTitle])

  // Follow the link group for single-instrument tickets, also when it picked its own symbol again during a lookup here.
  useEffect(() => {
    if (!linked || legs.length > 1) return
    if (!lookup && legs[0]?.instrument.symbol === linked.symbol) return
    // Picked before this order was put here, and only now looked up: the order is the newer one, and stays as it is.
    if (stagedAt === newestPick(params.link)) return
    const cleared = closeSrc && !goingOut && !(phase.kind === 'outcome' && phase.sent)
    setNotice(cleared ? `The linked symbol changed to ${nameOfSymbol(linked.symbol)}: the closing order for ${nameOfSymbol(legs[0]?.instrument.symbol ?? '')} was cleared.` : null)
    startDraft([{ instrument: linked, side: 'buy', ratio: 1 }])
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [linked?.symbol, !!lookup?.newerPick])

  // A staged close is only good while its position is exactly what it was and live (H3).
  // Through the server's own update it is kept, unreviewed: nothing can be reviewed or sent until the account is live again, and then its position is compared.
  const server = useUpdates()?.server
  const updating = !!(server?.busy || server?.restarting)
  const keptThrough = useRef(false)
  useEffect(() => {
    keptThrough.current = !dataLive && (keptThrough.current || updating)
    if (!closeSrc) return
    // Once the close is on its way, its outcome is what matters. "New order" or an edit makes it a draft again, guarded as before.
    if (goingOut || (phase.kind === 'outcome' && phase.sent)) return
    const pos = account.positions.find((p) => p.key === closeSrc.positionKey)
    if (dataLive && pos && pos.quantity === closeSrc.quantity) return
    if (keptThrough.current) {
      if (phase.kind !== 'reviewing' && phase.kind !== 'reviewed') return
      reviewSeq.current++
      reviewLock.current = false
      return setPhase({ kind: 'editing' })
    }
    startDraft([])
    setPhase({ kind: 'editing' })
    setNotice(dataLive ? 'The position changed since Close was clicked: the closing order was cleared. Close it again from Positions.' : 'Account data is not live: the staged closing order was cleared.')
  }, [closeSrc, account.positions, dataLive, phase, updating])

  // Nor is a review of an order that closes anything: it was made on what was held then. The quantity stays what the trader reviewed.
  const reviewedOn = useRef({ ...holding, legs })
  useEffect(() => {
    const was = reviewedOn.current
    if (was.acct === acct && was.closing.join() === closing.join() && (was.old || !closingOld)) {
      was.legs = legs
      return
    }
    if (closeSrc || goingOut || (phase.kind !== 'reviewing' && phase.kind !== 'reviewed')) return
    reviewSeq.current++
    reviewLock.current = false
    setPhase({ kind: 'editing' })
    // Other legs or sides close something else, with the same held: the trader's own edit is no news.
    if (was.legs === legs) setNotice(`${holdingChanged(was)}: check the quantity and review again.`)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [holdingKey, phase, legs])

  const legSyms = useMemo(() => legs.map((l) => quoted(l).instrument.streamerSymbol), [legs, full, lookup])
  useThrottledQuotes(legSyms, 150)
  // Only live quotes price an order; startup-cache quotes are display only (H3).
  const quotes: (Quote | undefined)[] = legSyms.map(getLiveQuote)
  const apiLegs = legs.map((l) => ({ action: legAction(l, single), quantity: l.ratio }))
  // Shared pricing model: signed net per gcd unit, two-sided quotes only.
  const midSigned = single ? (strictMid(quotes[0]) !== undefined ? { net: strictMid(quotes[0])!, magnitude: strictMid(quotes[0])!, effect: (isBuy(apiLegs[0].action) ? 'Debit' : 'Credit') as PriceEffect } : undefined) : midNet(apiLegs, quotes)
  const mid = midSigned?.magnitude
  // Tick tables are price-tiered (e.g. 0.05 below $3, 0.10 above), so look the
  // tick up at the price being quoted. Spreads use the first leg's table.
  const midTick = tickFor(first, mid ?? 0)
  const autoEffect: PriceEffect = single ? (isBuy(apiLegs[0]?.action ?? 'Buy to Open') ? 'Debit' : 'Credit') : (midSigned?.effect ?? (isBuy(apiLegs[0]?.action ?? 'Buy to Open') ? 'Debit' : 'Credit'))
  const priceEffect = single ? autoEffect : (effect ?? autoEffect)
  const autoPrice = mid !== undefined ? roundToTick(mid, midTick) : undefined
  const typedPrice = parsePrice(price)
  const limitPrice = typedPrice ?? autoPrice
  const tick = tickFor(first, limitPrice ?? mid ?? 0)
  const tickAt = (at: number) => tickFor(first, at)

  /** The − and + buttons, as the arrow keys in the price box: one tick, never below zero. Text that is no price stays. */
  const nudge = (dir: 1 | -1) => {
    if (limitPrice === undefined || Number.isFinite(limitPrice)) setPrice(priceText(stepPrice(limitPrice ?? 0, dir, tickAt)))
  }

  /** ↑ and ↓ in the quantity box. Text that is no number stays, as in the price box. */
  const stepQty = (steps: number) => {
    const next = (typedQty ?? 0) + steps
    if (next > 0) ownQty(plainText(next))
    else if (typedQty! > 1) ownQty('1')
  }

  /** Natural (cross the market) and far side, per spread unit, signed. */
  const sidePrice = (which: 'natural' | 'far') => (single ? undefined : naturalNet(apiLegs, quotes, which))
  const setFromSide = (which: 'bid' | 'ask') => {
    if (single) {
      const v = quotes[0]?.[which]
      if (v !== undefined) setPrice(quoteText(v))
      return
    }
    // Bid is the lower price and Ask the higher. A debit pays up at the ask
    // (natural); a credit sells down at the bid. Keep the sign: a spread can
    // flip between debit and credit.
    const credit = (midSigned?.effect ?? priceEffect) === 'Credit'
    const p = sidePrice((which === 'ask') === credit ? 'far' : 'natural')
    if (!p) return
    setPrice(priceText(roundToTick(p.magnitude, tickFor(first, p.magnitude))))
    setEffect(p.effect)
  }

  const priced = orderType === 'Limit' || orderType === 'Stop Limit'
  const stopped = orderType === 'Stop' || orderType === 'Stop Limit'
  const [stopPrice, tpPrice, slPrice] = [stop, tp, sl].map(parsePrice)
  const request = (px = limitPrice): OrderRequest => ({
    orderType,
    timeInForce: tif,
    gtcDate: tif === 'GTD' ? gtcDate : undefined,
    price: priced ? px : undefined,
    priceEffect: priced ? priceEffect : undefined,
    stopTrigger: stopped ? stopPrice : undefined,
    legs: legs.map((l) => ({
      instrumentType: l.instrument.instrumentType,
      symbol: l.instrument.symbol,
      quantity: l.ratio * qty,
      action: legAction(l, single)
    }))
  })
  const bracketReq = (px = limitPrice): BracketRequest => ({ entry: request(px), takeProfit: tpPrice, stopLoss: slPrice, exitTif: 'GTC' })
  /** A staged Close is a close all the way out: the server sends it only while it closes. A future's "Sell" does not say so by itself. */
  const closesIf = (exits: boolean) => (!!closeSrc && single && !exits && legs[0].side === (closeSrc.quantity > 0 ? 'sell' : 'buy') && !legs[0].action?.endsWith('to Open')) || undefined
  // Everything that defines the order, including the account it goes to.
  const keyIf = (exits: boolean, px = limitPrice) => draftKey({ acct, legDraft, closes: closesIf(exits), bracket: exits ? bracketReq(px) : null, order: exits ? null : request(px) })
  /** The order on its way or sent. Its own fill changes the position, which must not add or drop its exits: that would be another order, free to send. */
  const outKey = goingOut || (phase.kind === 'outcome' && phase.sent) ? phase.key : undefined
  const outWithExits = bracket && !!outKey && outKey === keyIf(true)
  /** An exit is for an order that opens; a future's Buy or Sell says so only from flat, as the server wants it. */
  const opens = single && (outWithExits || (legs[0].instrument.instrumentType === 'Future' ? positionQty(legs[0].instrument.symbol) === 0 : apiLegs[0].action.endsWith('to Open')))
  // A tick left from before, on an order that can't have exits, goes when that order does. One made after it was sent is an edit.
  useEffect(() => {
    if (outKey && !opens) setBracket(false)
  }, [outKey, opens])
  const useBracket = bracket && opens && orderType !== 'Market'
  const closes = closesIf(useBracket)
  const key = keyIf(useBracket)

  // ANY change to the draft invalidates a review in flight or on screen.
  const lastKey = useRef(key)
  useEffect(() => {
    if (lastKey.current === key) return
    lastKey.current = key
    reviewSeq.current++
    // The new values can be reviewed at once: the old answer is dropped when it comes.
    reviewLock.current = false
    setPhase((p) => {
      if ((p.kind === 'reviewing' && !p.send) || p.kind === 'reviewed') return { kind: 'editing' }
      // A material edit releases the latch of a sent draft (a new order); a
      // failed review is about the old draft: clear it either way.
      if (p.kind === 'outcome') return { kind: 'editing' }
      return p
    })
  }, [key])

  const readOnly = !!settings?.readOnly
  const noTrade = useLacks('trade')
  /** nothing can be sent from here: reviews only */
  const reviewOnly = readOnly || noTrade
  /** the server refuses every review, and with it any new order */
  const noReview = useLacks('preview')
  // Review + send in one action only where the server allows it (never production,
  // and never when the environment is not known).
  const quickSend = !!settings && !settings.confirmOrders && (status?.env === 'mock' || status?.env === 'sandbox') && !reviewOnly
  const current = phase.kind === 'outcome' ? intents.get(phase.intentId ?? '') : phase.kind === 'reviewed' || phase.kind === 'sending' ? phase.intent : undefined
  const reviewed = phase.kind === 'reviewed' && phase.key === key && phase.intent.accountNumber === acct ? phase.intent : undefined
  const busy = phase.kind === 'reviewing' || phase.kind === 'sending'
  const isPrice = (v: number | undefined) => v !== undefined && Number.isFinite(v) && v > 0
  // Limit orders need a price: the field or, once a quote arrives, the mid. Only a spread's net can be zero.
  const badLimit = priced && !isPrice(limitPrice) && (single || limitPrice !== 0)
  const badStop = stopped && !isPrice(stopPrice)
  const badTp = useBracket && tpPrice !== undefined && !isPrice(tpPrice)
  const badSl = useBracket && slPrice !== undefined && !isPrice(slPrice)
  /** the first number that is missing or is none */
  const badNumber = legs.some((l) => !l.ratio)
    ? 'Enter a whole ratio for each leg'
    : (badQty ??
      (badLimit
        ? typedPrice !== undefined
          ? enterValid(price, 'limit price')
          : limitPrice === undefined
            ? 'Waiting for a live bid and ask… or enter a limit price'
            : 'Enter a limit price'
        : badStop
          ? stopPrice === undefined
            ? 'Enter a stop trigger'
            : enterValid(stop, 'stop trigger')
          : badTp
            ? enterValid(tp, 'take profit')
            : badSl
              ? enterValid(sl, 'stop loss')
              : undefined))
  const waitHint = lookup ? (lookup.error ? 'No symbol to order' : `Looking up ${nameOfSymbol(lookup.standIn.symbol)}…`) : !dataLive ? 'Waiting for live account data…' : badNumber ? badNumber : tooSmall(useBracket ? bracketReq() : request()).map(plainWords)[0]
  const notReady = noReview || busy || !!waitHint

  /** What is sent keeps its actions: its own fill changes the position, and "Sell to Close" must not turn into a new "Sell to Open" draft. */
  const freezeActions = () => setLegs(legs.map((l, i) => ({ ...l, action: apiLegs[i].action })))

  /** A sent draft (any outcome, unknown included) stays latched until "New order" or an edit. */
  const latched = phase.kind === 'outcome' && !!phase.sent && phase.key === key

  /** Nothing but the symbol of its link group, which comes back by itself. */
  const follows =
    legs.length === 1 && legs[0].instrument.symbol === linked?.symbol && legs[0].side === 'buy' && !legs[0].action && !closeSrc &&
    usual !== null && orderType === 'Limit' && tif === 'Day' && !(price || stop || effect || bracket) && !busy && !reviewed

  /** The latched order's record: a quick send that failed has only the id it was asked with. */
  const latchedIntent = current ?? (latched && quickOp.current?.key === key ? [...intents.values()].find((i) => i.clientRequestId === quickOp.current?.id) : undefined)
  // without any record it was refused before it was even reviewed; a record that cannot be found says nothing
  const wasSent = latchedIntent ? sentText(latchedIntent) : phase.kind === 'outcome' && phase.intentId ? 'It is not known whether this order was sent.' : NOT_SENT
  useDraft(legs.length > 0 && (!latched || wasSent === NOT_SENT) && !follows)

  // Accept orders staged by other panels in the same link color.
  // Once this order may have gone out, an added leg starts its own draft.
  const sentOrSending = (goingOut && phase.key === key) || (latched && wasSent !== NOT_SENT)
  useEffect(
    () =>
      onStage((o) => {
        if (o.color !== params.link) return false
        if (o.color === 'none' && !document.hasFocus()) return false
        setNotice(null)
        // A leg added to a staged close starts a new order: the position's size is not the new leg's. Nor does a leg join a symbol still being looked up.
        if (o.replace || sentOrSending || closeSrc || lookup || !legs.length) {
          const t = ticketLegs(o.legs)
          const optionPick = !o.source && t.legs.length === 1 && isOption(t.legs[0].instrument.instrumentType)
          if (sentOrSending && (!o.replace || optionPick)) setLegDraft((n) => n + 1)
          startDraft(t.legs, o.usualSize ? undefined : t.qty)
          if (o.replace && o.price !== undefined) {
            setPrice(quoteText(o.price))
            setEffect(o.priceEffect)
          }
          if (o.replace && o.stop !== undefined) {
            setOrderType('Stop')
            setStop(quoteText(o.stop))
          }
          if (o.replace && o.source?.kind === 'close') setCloseSrc({ positionKey: o.source.positionKey, quantity: o.source.quantity })
          setStagedAt(newestPick(params.link))
          return true
        }
        const more = o.legs.filter((l) => !legs.some((x) => x.instrument.symbol === l.instrument.symbol))
        if (legs.length + more.length > 4) {
          setNotice(`An order has at most four legs: ${more.map((l) => nameOfSymbol(l.instrument.symbol)).join(', ')} was not added, and the order here is as it was.`)
          return true
        }
        setStagedAt(newestPick(params.link))
        clearPrices()
        setLegs((prev) => {
          const next = [...prev]
          for (const l of o.legs) {
            const i = next.findIndex((x) => x.instrument.symbol === l.instrument.symbol)
            if (i >= 0) next[i] = { ...next[i], side: l.side, action: undefined }
            else next.push({ instrument: l.instrument, side: l.side, ratio: l.ratio })
          }
          return next
        })
        return true
      }),
    [params.link, sentOrSending, closeSrc, lookup, legs]
  )

  // What came of the order on screen is said here, while that can be seen; from then on by the app's results.
  const root = useRef<HTMLDivElement>(null)
  const [seen, setSeen] = useState(true)
  useEffect(() => {
    const io = new IntersectionObserver((e) => setSeen(e.at(-1)!.isIntersecting))
    io.observe(root.current!)
    return () => io.disconnect()
  }, [])
  const mine = phase.kind === 'editing' || phase.key !== key ? undefined : phase.kind === 'reviewed' || phase.kind === 'sending' ? phase.intent.id : phase.kind === 'outcome' && phase.intentId ? phase.intentId : quickOp.current?.id
  useHold(seen && mine ? [mine] : [])
  /** Back to the draft. A send that failed at once was read here. A later failure can come just as this is pressed, so the app's results say it. */
  const startOver = () => {
    const late = !!latchedIntent?.broker?.orderId || !!latchedIntent?.wasUnknown
    const result = resultsBox.get().find((r) => r.id === mine || (!!mine && r.intent?.clientRequestId === mine))
    if (mine && !late && result && resultVerdict(result, latchedIntent).kind === 'bad') void tasty.dismissResults([mine]).catch(() => {})
    setPhase({ kind: 'editing' })
  }

  /** The answer to a send belongs to the order that was sent. If the ticket shows another one by now, it is in the app's results. */
  const movedOn = (sentKey: string) => {
    if (lastKey.current === sentKey) return false
    setPhase({ kind: 'editing' })
    return true
  }

  /** what is on its way from here, while it can still be given up */
  const goingId = phase.kind === 'sending' ? phase.intent.id : goingOut ? [...intents.values()].find((i) => i.clientRequestId === quickOp.current?.id)?.id : undefined
  const giveUp = useStop(goingId ? [goingId] : [])
  const offline = useOffline()
  /** the connection's part in it, before anything else a button says of its order */
  const cut = giveUp && offline ? 'No connection yet: nothing was sent' : offline
  /** `said`: quick send, from its button only, with what it said when it was pressed. Anything else reviews. */
  const doReview = async (said?: string) => {
    const send = said !== undefined
    if (!legs.length || !acct || notReady || latched || reviewLock.current || sendLock.current) return
    reviewLock.current = true
    // From here on this is an order, not a suggestion, and what became of the one before it is no news.
    setUsual(null)
    setNotice(null)
    reviewedOn.current = { ...holding, legs }
    // Freeze both the price and its direction: a spread can cross zero as quotes move.
    const px = priced ? limitPrice : undefined
    if (priced && typedPrice === undefined && px !== undefined) setPrice(priceText(px))
    if (!single) setEffect(priceEffect)
    const frozenKey = keyIf(useBracket, px)
    lastKey.current = frozenKey
    const token = ++reviewSeq.current
    setPhase({ kind: 'reviewing', token, key: frozenKey, send })
    // Quick send has its own stable operation id per frozen draft: a retry returns the same intent.
    if (send && quickOp.current?.key !== frozenKey) quickOp.current = { key: frozenKey, id: crypto.randomUUID() }
    if (send) {
      sendLock.current = true
      freezeActions()
    }
    try {
      const intent = await tasty.preview({
        accountNumber: acct,
        ...(useBracket ? { operation: 'bracket' as const, bracket: bracketReq(px) } : { operation: 'place' as const, order: request(px), closes }),
        clientRequestId: send ? quickOp.current!.id : crypto.randomUUID(),
        submit: send || undefined
      }, said)
      // Answered: this operation is over. Only a send with no answer keeps its id, so trying again cannot send it twice.
      if (send) quickOp.current = null
      putIntent(intent)
      if (send) rememberSize(intent)
      const differs = send && intent.outcome === 'reviewed' ? DIFFERS : undefined
      if (send && movedOn(frozenKey)) return
      // An answer to an out-of-date review is ignored (a quick send still latches).
      if (token !== reviewSeq.current && !(send && intent.dispatch !== undefined)) return send ? setPhase({ kind: 'editing' }) : undefined
      if (send && intent.dispatch !== undefined) setPhase({ kind: 'outcome', intentId: intent.id, key: frozenKey, sent: true })
      else {
        setPhase(intent.outcome === 'reviewed' ? { kind: 'reviewed', key: frozenKey, intent } : { kind: 'outcome', intentId: intent.id })
        if (differs) setSendError(differs)
      }
    } catch (e) {
      if (token !== reviewSeq.current && !send) return
      if (send && movedOn(frozenKey)) return
      // A quick send that failed in transit may have gone out: stay latched, and say so also after an edit.
      setPhase({ kind: 'outcome', intentId: '', error: cleanError(e), key: frozenKey, sent: send })
    } finally {
      // an out-of-date review no longer holds the lock: a newer one may
      if (send || token === reviewSeq.current) reviewLock.current = false
      if (send) sendLock.current = false
    }
  }

  const doSend = async (said: string) => {
    if (sendLock.current || !reviewed || reviewOnly || offline) return
    sendLock.current = true
    const intent = reviewed
    const sentKey = key
    if (document.activeElement === frozen.current || document.activeElement?.closest('.ticket-actions')) holdFocus()
    freezeActions()
    setSendError(null)
    setPhase({ kind: 'sending', key: sentKey, intent })
    try {
      // Exactly the reviewed intent, on its own account. Never rebuilt here.
      const res = await tasty.submitIntent({ intentId: intent.id, accountNumber: intent.accountNumber }, said)
      putIntent(res)
      rememberSize(res)
      if (!movedOn(sentKey)) setPhase({ kind: 'outcome', intentId: res.id, key: sentKey, sent: true })
    } catch (e) {
      // Main throws only when nothing was sent (permissions, lock, Touch ID);
      // a lost answer comes back as an `unknown` intent instead. The review
      // stays valid unless the server already says otherwise.
      if (movedOn(sentKey)) return
      const latest = intentsBox.get().get(intent.id)
      setPhase((latest?.outcome ?? 'reviewed') === 'reviewed' && Date.now() < intent.expiresAt ? { kind: 'reviewed', key: sentKey, intent } : { kind: 'outcome', intentId: intent.id, error: cleanError(e), key: sentKey, sent: true })
      setSendError(cleanError(e))
    } finally {
      sendLock.current = false
    }
  }
  // Whatever the server says about a reviewed intent beats the review on screen.
  const reviewedNow = reviewed && intents.get(reviewed.id)?.outcome
  useEffect(() => {
    if (reviewed && reviewedNow && reviewedNow !== 'reviewed') setPhase({ kind: 'outcome', intentId: reviewed.id, key, sent: true })
  }, [reviewed, reviewedNow, key])
  // What Send sends comes into view with it: the review, its warnings and the words on the button.
  const body = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (reviewed) body.current?.scrollTo(0, body.current.scrollHeight)
  }, [reviewed])
  /**
   * The button that was pressed goes: the focus would go with it. It waits on
   * the ticket, and once the order is reviewed it is on what Send would send,
   * where no key sends but ⌘↵. Never on Send itself. Whoever moved on keeps theirs.
   */
  const frozen = useRef<HTMLDivElement>(null)
  const holdFocus = () => body.current?.focus({ preventScroll: true })
  useEffect(() => {
    if (reviewed && document.activeElement === body.current) frozen.current?.focus({ preventScroll: true })
  }, [reviewed])
  const [sendError, setSendError] = useState<string | null>(null)
  useEffect(() => setSendError(null), [key])

  const flipSide = (side: 'buy' | 'sell') => {
    setLegs((ls) => ls.map((l, i) => (i === 0 ? { ...l, side, action: undefined } : l)))
  }

  /** The net price and its debit/credit belong to these ratios and sides: changing one starts without a price. */
  const changeLeg = (i: number, next: TicketLeg) => {
    if (next.ratio !== legs[i].ratio || next.side !== legs[i].side) clearPrices()
    setLegs(legs.map((l, j) => (j === i ? next : l)))
  }

  /** The leg left alone has no ratio field: its ratio moves into the quantity, so what is shown is what is sent. */
  const removeLeg = (i: number) => {
    const rest = legs.filter((_, j) => j !== i)
    clearPrices()
    if (rest.length === 1) ownQty(qty * rest[0].ratio ? plainText(qty * rest[0].ratio) : '')
    setLegs(rest.length === 1 ? [{ ...rest[0], ratio: 1, ratioText: undefined }] : rest)
  }

  /** Enter in an order field reviews (never sends). Auto-repeat and anything while busy are ignored. */
  const onFieldKey = (e: React.KeyboardEvent) => {
    if (e.key !== 'Enter' || e.metaKey || e.ctrlKey) return
    e.preventDefault()
    if (e.repeat || busy || reviewed) return
    void doReview()
  }

  /** ⌘↵ / Ctrl+Enter anywhere in the ticket (except on a button, which keeps its own activation) sends a reviewed order. */
  const onKey = (e: React.KeyboardEvent) => {
    if (e.key !== 'Enter' || !(e.metaKey || e.ctrlKey)) return
    const el = e.target as HTMLElement
    if (el.tagName === 'BUTTON' || el.tagName === 'SELECT' || el.closest('.symbol-input')) return
    e.preventDefault()
    if (e.repeat || !reviewed || reviewOnly) return
    void doSend(describe())
  }

  const posQty = first ? positionQty(first.symbol) : 0
  const units = spreadUnits(request().legs)
  const multiplierOf = (i: Instrument) => i.multiplier ?? (i.instrumentType === 'Equity Option' ? 100 : i.instrumentType === 'Equity' ? 1 : undefined)
  const mult = commonMultiplier(legs.map((l) => multiplierOf(l.instrument)))
  const est = !lookup && limitPrice !== undefined && !('error' in units) && !('error' in mult) ? limitPrice * units.units * mult.multiplier : undefined

  /** What the exits are worth: of the draft, and of the reviewed order from exactly what the server will send. */
  const perPoint = first && !lookup ? multiplierOf(first) : undefined
  const draftEntry = request()
  const entryPrice = orderPrice(draftEntry)
  const exitFrom = isPrice(entryPrice) ? entryPrice : undefined
  /** a stop's fill is not its price: an exit's, and also the entry's own */
  const aboutEntry = orderType === 'Stop'
  const frozenExits = (() => {
    if (reviewed?.operation !== 'bracket') return []
    const { order, exits = [] } = partsOf(reviewed)
    return exits.flatMap((x) => {
      const stop = x.orderType !== 'Limit'
      const worth = exitResult(order, orderPrice(x), perPoint)
      return worth ? [{ name: stop ? 'Stop loss' : 'Take profit', worth, about: stop || order.orderType === 'Stop' }] : []
    })
  })()
  const exitId = useId()

  /** The draft in words. */
  const words = () => {
    const order = { ...request(), stopTrigger: stopPrice || undefined }
    return describeRequest(useBracket ? { ...bracketReq(), entry: order } : order, status?.env)
  }
  /** Everything the button's order does, exits included: once reviewed, read from the request the server will send. */
  const describe = () => {
    const intent = reviewed ?? (phase.kind === 'sending' ? phase.intent : undefined)
    return intent ? intentTerms(intent) : `${words()} · ${acct ?? 'no account'}`
  }
  const live = status?.env === 'production'
  const sideClass = single ? (legs[0]?.side === 'sell' ? 'sell' : 'buy') : priceEffect === 'Credit' ? 'sell' : 'buy'
  const review = reviewed?.dryRun ?? (phase.kind === 'sending' ? phase.intent.dryRun : undefined)
  const [, setSecond] = useState(0)
  useEffect(() => {
    if (!reviewed) return
    const t = setInterval(() => setSecond((n) => n + 1), 1000)
    return () => clearInterval(t)
  }, [reviewed])
  const expiresIn = reviewed ? Math.max(0, Math.round((reviewed.expiresAt - Date.now()) / 1000)) : 0

  // The picker stays as it was during a lookup: a change here tells it that something newer is shown.
  const picker = lookup?.picker ?? { initial: single ? (first?.symbol ?? '') : '', selection: [drafts, linked?.symbol, ...legs.map((l) => l.instrument.symbol)].join() }

  return (
    // busy, under review or on its way: a letter typed at it does not go into its symbol box
    <div className="panel ticket" ref={root} data-busy={busy || !!reviewed || undefined} onKeyDown={onKey}>
      <Toolbar>
        <LinkPicker value={params.link} onChange={(link) => update({ link })} />
        <SymbolInput
          {...picker}
          placeholder="Symbol"
          onLookup={(symbol) => {
            const mine: Instrument = { symbol, streamerSymbol: '', instrumentType: 'Equity' }
            standIn.current = mine
            setNotice(null)
            startDraft([{ instrument: mine, side: 'buy', ratio: 1 }])
            setAsked({ standIn: mine, picker })
            return (error) => setAsked((l) => (l?.standIn === mine ? { ...l, error: error ?? 'another panel picked a symbol', newerPick: !error } : l))
          }}
          onResolve={(inst) => {
            const mine = standIn.current
            // The draft first: the link would otherwise start its own.
            flushSync(() => setLegs((ls) => ls.map((l) => (l.instrument === mine ? { ...l, instrument: inst } : l))))
            if (params.link !== 'none') setLinked(params.link, inst)
          }}
        />
        <span className="spacer" />
        <span className="muted mono" title="Orders from this ticket go to this account">{acct}</span>
      </Toolbar>
      {notice && <div className="warn-box ticket-notice">{notice}</div>}
      {!legs.length ? (
        <Empty>Enter a symbol, or click a bid or ask in a linked option chain.</Empty>
      ) : (
        <div className="ticket-body scroll" ref={body} tabIndex={-1}>
          {lookup ? (
            <div className="quote-strip">
              <div className="qs-name">
                <b>{nameOfSymbol(lookup.standIn.symbol)}</b>
                <span className={lookup.error ? 'down' : 'muted'}>{lookup.error ? 'Not loaded' : 'Looking up…'}</span>
              </div>
            </div>
          ) : single ? (
            <QuoteStrip key={legs[0].instrument.symbol} leg={quoted(legs[0])} position={posQty} stale={positionStale(legs[0].instrument.symbol)} />
          ) : null}
          {lookup?.error && (
            <div className="error-box">
              {nameOfSymbol(lookup.standIn.symbol)} was not loaded: {plainWords(lookup.error)}. Enter a symbol to start an order.
            </div>
          )}

          {single ? (
            <div className="side-toggle">
              <button className={`buy ${legs[0].side === 'buy' ? 'on' : ''}`} onClick={() => flipSide('buy')}>
                Buy
              </button>
              <button className={`sell ${legs[0].side === 'sell' ? 'on' : ''}`} onClick={() => flipSide('sell')}>
                Sell
              </button>
            </div>
          ) : (
            <table className="grid legs">
              <thead>
                <tr>
                  <th>Action</th>
                  <th className="num">Ratio</th>
                  <th>Contract</th>
                  <th className="num">Bid × Ask</th>
                  <th className="num">Δ</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {legs.map((l, i) => (
                  <LegRow
                    key={l.instrument.symbol}
                    leg={quoted(l)}
                    single={false}
                    onChange={(nl) => changeLeg(i, nl)}
                    onRemove={() => removeLeg(i)}
                  />
                ))}
              </tbody>
            </table>
          )}

          <div className="form-grid">
            {single && (
              <label>
                <span>Action</span>
                <ActionSelect leg={legs[0]} onChange={(nl) => setLegs((ls) => ls.map((x, j) => (j === 0 ? nl : x)))} />
              </label>
            )}
            <label>
              <span>
                Quantity{usual && sizeFrom && (sizeFrom === 'last' || (dataLive && !closingOld)) && <em className="faint"> {sizeFrom === 'held' ? 'all you hold' : 'as last sent'}</em>}
              </span>
              <NumberField
                aria-label="Quantity"
                data-quantity=""
                whole={wholeQty}
                text={qtyText}
                bad={!!badQty && !(lookup && usual)}
                onKeyDown={onFieldKey}
                onText={ownQty}
                onStep={stepQty}
              />
            </label>
            <label>
              <span>Order type</span>
              <select value={orderType} onChange={(e) => setOrderType(e.target.value as OrderType)}>
                {TYPES.filter((t) => single || t === 'Limit').map((t) => (
                  <option key={t}>{t}</option>
                ))}
              </select>
            </label>
            <label>
              <span>Time in force</span>
              <select value={tif} onChange={(e) => setTif(e.target.value as TimeInForce)}>
                {TIFS.map((t) => (
                  <option key={t}>{t}</option>
                ))}
              </select>
            </label>
            {tif === 'GTD' && (
              <label>
                <span>Good until</span>
                <input type="date" value={gtcDate} onChange={(e) => setGtcDate(e.target.value)} />
              </label>
            )}
            {(orderType === 'Stop' || orderType === 'Stop Limit') && (
              <label>
                <span>Stop trigger</span>
                <NumberField text={stop} bad={badStop && stopPrice !== undefined} onKeyDown={onFieldKey} onText={setStop} tick={lookup ? undefined : tickAt} from={mid ?? quotes[0]?.last} placeholder="0.00" />
              </label>
            )}
            {!single && (
              <div className="field" role="group" aria-label="Price effect">
                <span>Price effect</span>
                <Seg
                  value={priceEffect}
                  onChange={(v) => setEffect(v)}
                  options={[
                    { v: 'Debit', label: 'Debit' },
                    { v: 'Credit', label: 'Credit' }
                  ]}
                />
              </div>
            )}
            {priced && (
              <div className="field span-all">
                <span>
                  Limit price{!single && ' (net per spread unit)'} <em className="faint">tick {tick}</em>
                </span>
                <div className="price-row">
                  <button className="step" title="Down one tick" aria-label="Down one tick" disabled={!!lookup} onClick={() => nudge(-1)}>
                    <Icon name="minus" />
                  </button>
                  <NumberField
                    aria-label="Limit price"
                    text={price}
                    bad={badLimit && typedPrice !== undefined}
                    placeholder={autoPrice !== undefined ? priceText(autoPrice) : '0.00'}
                    onKeyDown={onFieldKey}
                    onText={setPrice}
                    tick={lookup ? undefined : tickAt}
                    from={autoPrice ?? 0}
                  />
                  <button className="step" title="Up one tick" aria-label="Up one tick" disabled={!!lookup} onClick={() => nudge(1)}>
                    <Icon name="plus" />
                  </button>
                  <div className="seg chips">
                    <button disabled={!!lookup} onClick={() => setFromSide('bid')}>Bid</button>
                    <button
                      disabled={!!lookup}
                      onClick={() => {
                        if (autoPrice === undefined) return
                        setPrice(priceText(autoPrice))
                        if (!single && midSigned) setEffect(midSigned.effect)
                      }}
                    >
                      Mid
                    </button>
                    <button disabled={!!lookup} onClick={() => setFromSide('ask')}>Ask</button>
                  </div>
                </div>
              </div>
            )}
          </div>

          {single && orderType !== 'Market' && (
            <div className="bracket">
              {/* The row keeps its place on a close: a fill elsewhere can turn one into the other, and must not move Send under the pointer. */}
              <label className="check">
                <input type="checkbox" checked={useBracket} disabled={!opens} onChange={(e) => setBracket(e.target.checked)} />
                {/* both in one place, the one that isn't meant unseen: neither may take a line more than the other */}
                <span className="either">
                  <span className={opens ? '' : 'unseen'}>Attach take-profit / stop-loss (OTOCO)</span>
                  <span className={opens ? 'unseen' : ''}>Take-profit / stop-loss: {legs[0].instrument.instrumentType === 'Future' ? 'from flat' : 'opening'} only</span>
                </span>
              </label>
              {useBracket && (
                <div className="form-grid exits">
                  {(
                    [
                      ['Take profit', tp, setTp, badTp, tpPrice, 'limit', aboutEntry],
                      ['Stop loss', sl, setSl, badSl, slPrice, 'stop', true]
                    ] as const
                  ).map(([name, text, setText, bad, at, hint, about]) => (
                    <div key={name}>
                      <label>
                        <span>{name}</span>
                        <NumberField text={text} bad={bad} aria-describedby={exitId + hint} onKeyDown={onFieldKey} onText={setText} tick={lookup ? undefined : tickAt} from={exitFrom} placeholder={hint} />
                      </label>
                      <ExitWorth id={exitId + hint} worth={exitResult(draftEntry, at, perPoint)} about={about} />
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          <dl className="facts">
            <dt>{priceEffect === 'Credit' ? 'Est. credit' : 'Est. cost'}</dt>
            <dd>{orderType === 'Stop' ? 'Market price once triggered' : orderType !== 'Market' && est !== undefined ? fmtMoney(est) : orderType !== 'Market' && limitPrice !== undefined && Number.isFinite(limitPrice) ? `${priceText(limitPrice)} ${priceEffect.toLowerCase()}` : '—'}</dd>
            {review?.ok && (
              <>
                <dt>Buying power effect</dt>
                <dd>{fmtMoney(review.buyingPowerChange)}</dd>
                {review.newBuyingPower !== undefined && (
                  <>
                    <dt>New buying power</dt>
                    <dd>{fmtMoney(review.newBuyingPower)}</dd>
                  </>
                )}
                {review.fees !== undefined && (
                  <>
                    <dt>Fees</dt>
                    <dd>{fmtMoney(review.fees)}</dd>
                  </>
                )}
              </>
            )}
            {frozenExits.map((x) => (
              <Fragment key={x.name}>
                <dt>{x.name}</dt>
                <dd>
                  <ExitWorth worth={x.worth} about={x.about} />
                </dd>
              </Fragment>
            ))}
          </dl>

          {reviewed && (
            <div className="review-frozen" ref={frozen} tabIndex={-1} title={`Exactly what the server will send to ${BROKER_NAME[reviewed.env] ?? 'the broker'}`}>
              <div role="status">
                {reviewed.summary.map((l, i) => (
                  <div key={i} className={i === reviewed.summary.length - 1 ? 'muted' : ''}>
                    {plainWords(l)}
                  </div>
                ))}
                {reviewed.effectivePrice && (
                  <div className="muted">
                    Effective price {fmtExact(reviewed.effectivePrice.price)} {reviewed.effectivePrice.effect.toLowerCase()} ({reviewed.effectivePrice.basis})
                  </div>
                )}
              </div>
              <div className="faint">Review valid {expiresIn}s</div>
            </div>
          )}
          {reviewed && (reviewed.warnings.length > 0 || !reviewed.dryRun?.ok) && (
            <div className={`review ${reviewed.dryRun?.ok ? 'ok' : 'bad'}`} role={reviewed.dryRun?.ok ? 'status' : 'alert'}>
              {reviewed.dryRun?.errors.map((e, i) => (
                <div key={i} className="down">
                  {plainWords(e.message)}
                </div>
              ))}
              {reviewed.warnings.map((w, i) => (
                <div key={i} className="warn">
                  {plainWords(w.message)}
                </div>
              ))}
            </div>
          )}
          {reviewed?.dryRun?.ok && reviewed.warnings.length === 0 && <div className="review ok" role="status">Order checked by {BROKER_NAME[reviewed.env] ?? 'the server'}. No warnings.</div>}
          {phase.kind === 'outcome' && phase.error && !phase.intentId && <div className="review bad" role="alert">{plainWords(phase.error)}</div>}
          {phase.kind === 'outcome' && current?.outcome === 'denied' && current.dispatch === undefined ? (
            <div className="review bad" role="alert">
              {(current.dryRun?.errors.length ? current.dryRun.errors.map((e) => e.message) : [current.error ?? 'Did not pass review']).map((m, i) => (
                <div key={i} className="down">
                  {plainWords(m)}
                </div>
              ))}
            </div>
          ) : (
            phase.kind === 'outcome' && (phase.intentId || !phase.error) && (phase.error || current) && <OutcomeBox intent={current} error={current && current.outcome !== 'reviewed' ? undefined : phase.error} />
          )}
          {sendError && <div className="error-box" role="alert">{plainWords(sendError)}</div>}

          <div className="ticket-actions">
            {latched ? (
              <button className="primary" onClick={startOver} title={`${wasSent} Start a new one (the fields stay as they are).`}>
                New order
                <small>{describe()}</small>
              </button>
            ) : reviewOnly ? (
              <button className="primary" disabled={notReady} onClick={() => (holdFocus(), void doReview())}>
                {busy ? 'Checking…' : 'Review'}
                <small>{cut ?? waitHint ?? describe()}</small>
              </button>
            ) : reviewed || phase.kind === 'sending' ? (
              <>
                <ActButton className={`primary ${sideClass}`} disabled={phase.kind === 'sending' || !!offline} terms={describe()} onAct={(said) => void doSend(said)}>
                  {phase.kind === 'sending' ? 'Sending…' : `Send${live ? ' · LIVE' : ''}`}
                  <small>{cut ?? describe()}</small>
                </ActButton>
                <button className="ghost" disabled={phase.kind === 'sending' && !giveUp} onClick={giveUp ?? startOver}>
                  {giveUp ? 'Stop' : 'Edit order'}
                </button>
              </>
            ) : (
              <ActButton key={quickSend ? 'send' : 'review'} className="primary" disabled={notReady || !acct} terms={quickSend ? describe() : 'Review'} onAct={(said) => (holdFocus(), void doReview(quickSend ? said : undefined))}>
                {giveUp ? 'Sending…' : busy ? 'Checking…' : quickSend ? 'Send' : 'Review'}
                <small>{cut ?? waitHint ?? describe()}</small>
              </ActButton>
            )}
            {giveUp && phase.kind === 'reviewing' && (
              <button className="ghost" onClick={giveUp}>
                Stop
              </button>
            )}
            {(reviewOnly || noReview) && (
              <div className="note warn">
                {noReview
                  ? 'This device has no preview permission: orders can be neither reviewed nor sent. Settings > Connection shows how to allow it.'
                  : readOnly
                    ? 'Read-only: orders can be reviewed, not sent.'
                    : 'This device has no trade permission: orders can be reviewed, not sent. Settings > Connection shows how to allow it.'}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  )
}

/** The outcome of a sent intent, live from server events, and of the order in its place once it was changed; unknown outcomes can be rechecked. */
export function OutcomeBox({ intent, error }: { intent?: OrderIntent; error?: string }) {
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState<string | null>(null)
  const { orders } = useAccount()
  const intents = useIntents()
  if (error || !intent) return <div className="error-box" role="alert">{plainWords(error ?? 'Failed')}</div>
  const o = intent.outcome
  const id = intent.broker?.orderId
  const seen = { orders, intents: [...intents.values()] }
  const changed = changedLine(intent, seen)
  const text = changed?.text ?? `${OUTCOME_TEXT[o] ?? o}${id ? ` #${id}` : ''}${intent.broker?.status && o === 'accepted' ? ` · ${intent.broker.status}` : ''}`
  if (o === 'expired' && intent.stopped) return <div className="error-box" role="alert">Stopped. Nothing was sent.</div>
  if (intent.gone) return <div className="warn-box" role="alert">{plainWords(intent.error ?? '')}</div>
  if (o === 'accepted' || o === 'pending') {
    const exits = changedExits(intent, seen)
    // an order that ended without filling whole is no success, whoever ended it, nor is one whose reports disagree, nor a change whose result is not known
    // `broker.status` is in words: "Cancelled, 5 of 10 filled"
    const own = intent.broker && (intent.broker.orders.find((x) => x.id === id) ?? { status: intent.broker.status ?? '' })
    const good = [changed, ...exits].every((x) => !x || x.tone === 'ok') && (!!changed || !own || (!isUnconfirmed(own) && (!isDone(own) || orderStatus(own) === 'Filled')))
    return (
      <div className={good ? 'ok-box' : 'warn-box'} role="status">
        {text}
        {exits.map((x) => (
          <div key={x.text}>{x.text}</div>
        ))}
      </div>
    )
  }
  if (o === 'unknown')
    return (
      <div className="warn-box outcome-unknown">
        <div role="alert">
          <b>{text}</b>
        </div>
        <div className="muted">
          Account {intent.accountNumber} · ref {intent.externalIdentifier}
          {intent.lastCheckAt ? ` · last checked ${fmtTimeET(intent.lastCheckAt)} ET${intent.lastCheckComplete === false ? ' (incomplete)' : ''}` : ''}
        </div>
        <button
          className="small"
          disabled={busy}
          onClick={() => {
            setBusy(true)
            setFailed(null)
            void tasty
              .recheckIntent(intent.id)
              .then(putIntent, (e) => setFailed(cleanError(e)))
              .finally(() => setBusy(false))
          }}
        >
          Recheck
        </button>
        {failed && <div className="down">Recheck failed: {failed}. The outcome is still unknown.</div>}
      </div>
    )
  const why = intent.error || intent.broker?.rejectReason || intent.dryRun?.errors.map((e) => e.message).join('. ')
  return <div className="error-box" role="alert">{plainWords(`${text}${why ? `: ${why}` : ''}`)}</div>
}

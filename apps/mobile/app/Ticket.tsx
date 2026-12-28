// The trade ticket. Stocks, options (multi-leg), futures; limit, market,
// stop, stop-limit; every duration; a target and a stop.
// Always reviewed first: the server dry-runs and stores the exact order. The
// send button spells out that stored order, and Face ID / Touch ID signs it.
// Here is which of its faces is up (lib/ticketView.ts), its name and what stays
// in reach at the bottom; the faces are TicketForm and TicketReview.
import { nameOf, underlyingSymbol } from '@tasty-desk/core/symbols'
import { One } from 'one'
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import { unseen } from '../lib/answers'
import { conn } from '../lib/conn'
import { account } from '../lib/data'
import { mistakesIn } from '../lib/draftErrors'
import { draftTitle } from '../lib/draftWords'
import { px } from '../lib/format'
import { TRADE_KEY_SETUP, tradeGate, type Gate } from '../lib/gate'
import { haptic } from '../lib/haptics'
import { useKeyboardHeight } from '../lib/keyboard'
import { tradable } from '../lib/openContract'
import { review, ticketPhase } from '../lib/orders'
import { useFresh, useQuote } from '../lib/quotes'
import { GAP, PLOT, riskIn } from '../lib/riskFit'
import { aside, leadsTo, undoNewOrder, waiting } from '../lib/staging'
import { ticket, ui } from '../lib/state'
import { useStore } from '../lib/store'
import { useQuoteSubs, useTicks } from '../lib/subs'
import { barText, useTextScale } from '../lib/textScale'
import { plainWords, type TicketDraft } from '../lib/ticket'
import type { Phase } from '../lib/ticketMachine'
import { aboveKeys, cutOff, type TicketRow } from '../lib/ticketSheet'
import { saysInTicket, viewOf } from '../lib/ticketView'
import { EnvTag } from './bits'
import { Glyph } from './Glyph'
import { IntentOutcome } from './IntentView'
import { useSize } from './size'
import { MarketPrices, TicketForm, type Typing } from './TicketForm'
import { EditButton, NewFollowed, reviewHead, sentTitle, TicketReview, TicketSent } from './TicketReview'
import { Why } from './TicketParts'
import { useVisible } from './visible'

interface Props {
  testID?: string
  /** a closed sheet can still have it */
  open?: boolean
  /** its own button to close it, where there is no sheet to pull down */
  close?: ReactNode
  /** in a sheet: how much height all that matters most takes. What is below it shows once the sheet is pulled up */
  onNeeds?: (height: number) => void
  /** in a sheet: what shows under that where it rests, which stays empty */
  spare?: number
  /** in a sheet that cannot be as tall as that: Review stays at its foot */
  tight?: boolean
  /** the most height it can have here, above the keyboard */
  room?: number
}

export function Ticket({ testID = 'ticket', open = true, close, onNeeds, spare, tight, room }: Props) {
  const d = useStore(ticket)
  const phase = useStore(ticketPhase)
  const c = useStore(conn)
  const symbol = useStore(ui, (s) => s.symbol)
  const contract = useStore(ui, (s) => s.contract)
  const positions = useStore(account, (a) => a?.positions)
  const gate = tradeGate(c)
  const view = viewOf(phase)
  // Buy and Sell start at the mid of what is offered, so its quotes and its price step are asked for before
  const offered = contract ? tradable(contract, positions) : symbol
  useQuoteSubs(d.legs.length ? d.legs.map((l) => l.instrument.streamerSymbol) : [offered?.streamerSymbol])
  useTicks([symbol, contract])

  // what it says of an order counts as seen here, while somebody can read it
  const visible = useVisible()
  const kept = useStore(unseen)
  useEffect(() => (open ? saysInTicket(phase, visible) : undefined), [open, phase, visible, kept])

  // the number pad has no Done key: Review and a way to close the pad stay above it
  const keys = useKeyboardHeight()
  const covered = keys ? `max(0px, calc(${keys}px - var(--below, 0px)))` : 'var(--foot, env(safe-area-inset-bottom, 0px))'
  // iOS shows only the top of a sheet that is not pulled up: Review follows the fields there, and is held in view beside a chart or above the keyboard
  // (a review has nothing to hold: its Send follows what it is about, down to the edge of the sheet)
  const held = view === 'form' ? !onNeeds || keys > 0 || !!tight : !onNeeds
  const [typing, setTyping] = useState<Typing>()
  // and the field being typed in is in view above them, on a row that starts at the top
  const field = useRef<Element | null>(null)
  const [from, setFrom] = useState(0)

  // each face starts at its top, but for why an order did not go out: where that has no room above a Review held at the foot, it scrolls into view
  const body = useRef<HTMLDivElement | null>(null)
  const why = useRef<HTMLDivElement | null>(null)
  const toStart = () => requestAnimationFrame(() => (held && why.current ? why.current.scrollIntoView({ block: 'nearest' }) : body.current?.scrollTo({ top: 0 })))
  const said = phase.kind === 'failed' ? phase : phase.kind === 'reviewed' ? phase.intent.id : view
  useEffect(() => void toStart(), [said])
  // and so does the ticket once it is opened, its keyboard went or its Review took the foot, where only its top may show
  const [up, inSheet] = [keys > 0, !!onNeeds]
  useEffect(() => {
    if (open && !up && inSheet) toStart()
  }, [open, up, inSheet, held])

  const head = useRef<HTMLDivElement | null>(null)
  const part = useRef<HTMLDivElement | null>(null)
  const foot = useRef<HTMLDivElement | null>(null)
  const [headH, partH, footH] = [useSize(head).h, useSize(part).h, useSize(foot).h]
  // a spread's risk takes what the rest leaves of it, or is not there (lib/riskFit.ts)
  const riskBox = useRef<HTMLDivElement | null>(null)
  const [rest, setRest] = useState(0)
  useLayoutEffect(() => {
    // both at once: what is around it is as tall whatever of it is there
    const h = (e: HTMLElement | null) => e?.getBoundingClientRect().height ?? 0
    const now = Math.ceil(h(part.current) - (riskBox.current ? h(riskBox.current) + GAP : 0))
    // one that is set every time draws again without end (app/size.ts), and a point more or less is only rounding
    if (partH && Math.abs(now - rest) > 1) setRest(now)
  })
  const text = useTextScale()
  const risk = room && rest ? riskIn(room - headH - rest - footH - 1, barText(text), text) : { plot: PLOT, figures: true }
  const needs = headH + partH + (view === 'form' ? footH : 0)
  useEffect(() => {
    if (headH && partH && open) onNeeds?.(needs)
  }, [needs, headH, partH, open, onNeeds])

  // no half row looks out over a Review that is held at the foot, nor under the name while the keyboard is up
  const [cut, setCut] = useState(0)
  // a sheet that takes the height the keyboard leaves it does not draw this again by itself
  useSize(body)
  useLayoutEffect(() => {
    const b = body.current
    const rows = b && held ? rowsOf(b) : []
    const view = (b?.getBoundingClientRect().height ?? 0) + cut
    const at = keys && b && field.current ? rowIn(b, field.current) : undefined
    const now = at?.height ? aboveKeys(rows, at, view) : { from: 0, cut: keys ? 0 : cutOff(rows, view) }
    if (Math.abs(now.cut - cut) > 1) setCut(now.cut)
    if (Math.abs(now.from - from) > 1) setFrom(now.from)
  })
  const scrollThere = () => {
    if (keys && field.current) body.current?.scrollTo({ top: from })
  }
  // for a moment after a field gets the keyboard iOS moves it by itself, to where it stood before: until then it is put back, and from there on the scroll is the person's
  const settles = useRef(0)
  const onScroll = () => {
    if (Date.now() < settles.current && Math.abs((body.current?.scrollTop ?? from) - from) > 1) scrollThere()
  }
  useEffect(() => void requestAnimationFrame(scrollThere), [keys, typing, from, cut])

  // what follows the fields goes on under the home indicator; what is held ends above it
  const end = <div style={{ height: covered, flex: 'none' }} />
  const bottom = (
    <div ref={foot} className="tkBottom">
      {keys && typing === 'limit' && (d.orderType === 'Limit' || d.orderType === 'Stop Limit') ? <MarketPrices draft={d} testID="ticket-keys" /> : null}
      <ReviewButton draft={d} gate={gate} keys={keys > 0} />
    </div>
  )
  // Setup scrolls with the fields so it cannot push the price out of a short sheet.
  const after = (
    <>
      <NotSent phase={phase} box={why} />
      {!keys && gate.reason === TRADE_KEY_SETUP ? <Why text={gate.reason} /> : null}
    </>
  )
  return (
    <div className="tk" data-testid={testID}>
      <div ref={head} className="tkHead">
        <div className={view === 'form' ? 'tkHeadIn tkHeadWraps' : 'tkHeadIn tkHeadTop'}>
          <Head draft={d} phase={phase} env={c.status?.env} />
        </div>
        {close}
      </div>
      <div
        ref={body}
        className="tkBody scroll"
        data-testid="ticket-scroll"
        onPointerDown={() => void (settles.current = 0)}
        onScroll={onScroll}
        onFocus={(e) => {
          settles.current = Date.now() + 1000
          field.current = (e.target as HTMLElement).closest('.tkField, .tkSize')
        }}
      >
        {view === 'form' ? (
          <TicketForm draft={d} first={part} risk={risk} riskBox={riskBox} onTyping={setTyping} after={after} foot={held ? null : <>{bottom}<div style={{ height: spare, flex: 'none' }} /></>} />
        ) : phase.kind === 'sent' ? (
          <TicketSent phase={phase} part={part} />
        ) : phase.kind !== 'editing' ? (
          <TicketReview phase={phase} draft={d} gate={gate} part={part} />
        ) : null}
        {held ? null : end}
      </div>
      {held && cut ? <div style={{ height: cut, flex: 'none' }} /> : null}
      {view === 'form' && held ? bottom : null}
      {held ? end : null}
    </div>
  )
}

const inside = (e: Element) => Array.from((e.children as Iterable<Element> | undefined) ?? []).filter((c) => c.tagName !== '#TEXT')

/** Where this stands in the form, however far that is scrolled. */
function rowIn(body: HTMLElement, e: Element): TicketRow {
  const { top, height } = e.getBoundingClientRect()
  return { top: top - (inside(body)[0]?.getBoundingClientRect().top ?? 0), height }
}

/** The lines of the form: those of a block of several each for itself. */
function rowsOf(body: HTMLElement): TicketRow[] {
  const has = (e: Element, name: string) => String(e.className ?? '').split(' ').includes(name)
  const parts = inside(body)
  const at = (e: Element, keep?: boolean): TicketRow => ({ ...rowIn(body, e), keep })
  return parts.flatMap(inside).flatMap((e) => (has(e, 'tkFields') ? inside(e).map((c, i) => at(c, !i)) : has(e, 'tkRows') ? inside(e).map((c) => at(c, has(e, 'tkWhyNot'))) : [at(e)]))
}

/** Asks the server what this order would do. Nothing is sent. */
function ReviewButton({ draft: d, gate, keys }: { draft: TicketDraft; gate: Gate; keys: boolean }) {
  const contract = useStore(ui, (s) => s.contract)
  const positions = useStore(account, (a) => a?.positions)
  const wrong = Object.keys(mistakesIn(d)).length > 0
  // the short form of the first says no more than it
  const why = [!d.legs.length && contract && !tradable(contract, positions) ? 'Its quotes are still on their way from the server.' : undefined, gate.reason, !gate.canPreview && gate.previewReason?.startsWith('This device') ? gate.previewReason : undefined].filter((x) => x !== undefined)
  return (
    <>
      {why.map((w) => (w === TRADE_KEY_SETUP ? null : <Why key={w} text={w} />))}
      <div className="tkRow">
        <button
          type="button"
          className="tkMain"
          data-testid="ticket-review"
          disabled={!gate.canPreview || !d.legs.length || wrong}
          onClick={() => {
            haptic.tap()
            One.Keyboard.dismiss()
            void review()
          }}
        >
          Review
        </button>
        {keys ? (
          <button type="button" className="tkStep tkKeys" aria-label="Close the keyboard" data-testid="ticket-keys-close" onClick={() => One.Keyboard.dismiss()}>
            <Glyph name="keyboard.chevron.compact.down" size={19} tone="text" />
          </button>
        ) : null}
      </div>
    </>
  )
}

/** Why the last order asked for or sent from here did not go out: the fields are still as they were for it. */
function NotSent({ phase: p, box }: { phase: Phase; box: RefObject<HTMLDivElement | null> }) {
  if (p.kind === 'failed')
    return (
      <div ref={box} className="tkRows tkWhyNot" data-testid="ticket-review-result">
        {p.messages.map((m, i) => (
          <span key={i} className="tkSaid down">
            {plainWords(m)}
          </span>
        ))}
      </div>
    )
  if (p.kind !== 'sent') return null
  return (
    <div ref={box} className="tkRows tkWhyNot" data-testid="ticket-result">
      <IntentOutcome intent={p.intent} testID="ticket-outcome" />
    </div>
  )
}

function Head({ draft: d, phase, env }: { draft: TicketDraft; phase: Phase; env: Parameters<typeof EnvTag>[0]['env'] }) {
  const view = viewOf(phase)
  const offered = useStore(ui, (s) => s.contract ?? s.symbol)
  if (view !== 'form')
    return (
      <>
        <span className="tkTitle tkTitleBig">{phase.kind === 'sent' ? sentTitle(phase) : reviewHead(phase, d).title}</span>
        <span className="tkHeadTag">
          <EnvTag env={'intent' in phase && phase.intent ? phase.intent.env : env} testID="ticket-env" />
        </span>
        <span className="grow" />
        {phase.kind === 'reviewed' || phase.kind === 'reviewing' ? <EditButton /> : null}
      </>
    )
  const { title, when } = d.legs.length ? draftTitle(d) : { title: nameOf(offered.symbol, offered.instrumentType), when: '' }
  return (
    <>
      <span className="tkTitle">{title}</span>
      {when ? <span className="tkNote">{when}</span> : null}
      <EnvTag env={env} testID="ticket-env" />
      <span className="grow" />
      <HeadEnd draft={d} />
    </>
  )
}

/** Back to the order this one took the place of, on to the symbol on the chart, or else the market. */
function HeadEnd({ draft: d }: { draft: TicketDraft }) {
  const { symbol } = useStore(ui)
  const before = waiting(useStore(aside), d)
  const [leg, ...others] = d.legs
  const to = leadsTo(d, useStore(aside), symbol)
  if (to === 'back' && before) {
    const back = `Back to ${underlyingSymbol(before.legs[0].instrument.symbol)}`
    return (
      <button
        type="button"
        className="tkHeadBtn"
        aria-label={back}
        data-testid="ticket-undo"
        onClick={() => {
          haptic.select()
          undoNewOrder()
        }}
      >
        {/* beside a spread's longer name, its height goes to the order's risk */}
        {others.length ? 'Back' : back}
      </button>
    )
  }
  if (to === 'new') return <NewFollowed />
  return leg && !others.length ? <Market streamer={leg.instrument.streamerSymbol} /> : null
}

function Market({ streamer }: { streamer: string | undefined }) {
  const q = useQuote(streamer)
  const fresh = useFresh(streamer)
  return (
    <span className={fresh ? 'tkMarket' : 'tkMarket stale'} data-testid="ticket-market">
      <span>{`Bid ${px(q?.bid)}`}</span>
      <span>{`Ask ${px(q?.ask)}`}</span>
    </span>
  )
}

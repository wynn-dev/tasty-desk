// The ticket's other faces: what the server stored, laid out for reading, with
// the button that signs exactly that under it; and an order that went out while
// nobody knows yet what became of it. Neither can be written in: Edit goes back.
import { orderNow } from '@tasty-desk/core/changed'
import { nameOf } from '@tasty-desk/core/symbols'
import type { OrderIntent } from '@tasty-desk/core/types'
import { useEffect, useState, type RefObject } from 'react'
import { everyOrder, positionQty } from '../lib/data'
import type { Gate } from '../lib/gate'
import { haptic } from '../lib/haptics'
import { intents } from '../lib/intents'
import { signedWords, tail } from '../lib/orderFlow'
import { editTicket, recheck, send } from '../lib/orders'
import { askedWords, reviewWords } from '../lib/reviewWords'
import { makesRoom, startFollowed } from '../lib/staging'
import { ui } from '../lib/state'
import { useStore } from '../lib/store'
import { buildOrder, describeChanged, envLabel, plainWords, type TicketDraft } from '../lib/ticket'
import type { Phase, Sent } from '../lib/ticketMachine'
import { IntentOutcome, SendButton, Summary } from './IntentView'
import { Alert, Figures, LateSpinner, Row, Why } from './TicketParts'

type InReview = Extract<Phase, { kind: 'reviewing' | 'reviewed' | 'sending' | 'failed' }>

/** Back to the fields, as they were. */
const edit = () => {
  haptic.select()
  editTicket((d) => ({ ...d }))
}

/** The title of a review: the server's own order once it answered, and before that what it was asked for. */
export function reviewHead(p: Phase, d: TicketDraft): { title: string; terms?: string } {
  const intent = 'intent' in p ? p.intent : undefined
  if (intent) return reviewWords(intent) ?? { title: 'Review' }
  return d.legs.length ? askedWords(buildOrder(d, positionQty)) : { title: 'Review' }
}

export const EditButton = () => (
  <button type="button" className="tkHeadBtn" onClick={edit} data-testid="ticket-edit">
    Edit
  </button>
)

/** Starts an order for the symbol on the chart. The one that is here waits behind it, as it was written. */
export function NewFollowed() {
  const symbol = useStore(ui, (s) => s.symbol)
  return (
    <button
      type="button"
      className="tkHeadBtn"
      data-testid="ticket-follow"
      onClick={() => {
        haptic.select()
        startFollowed()
      }}
    >
      {`New ${nameOf(symbol.symbol, symbol.instrumentType)} order`}
    </button>
  )
}

export function TicketReview({ phase: p, draft, gate, part }: { phase: InReview; draft: TicketDraft; gate: Gate; part: RefObject<HTMLDivElement | null> }) {
  const { terms } = reviewHead(p, draft)
  const intent = 'intent' in p ? p.intent : undefined
  const symbol = useStore(ui, (s) => s.symbol)
  const other = makesRoom(p, draft, symbol)
  return (
    <div ref={part} className="tkPart tkReview" data-testid={p.kind === 'reviewing' ? 'ticket-reviewing' : 'ticket-review-result'}>
      {terms || other ? (
        <div className="tkTerms2 tkOther">
          <span>{terms}</span>
          {other ? <NewFollowed /> : null}
        </div>
      ) : null}
      {p.kind === 'reviewing' ? <Asked draft={draft} /> : p.kind === 'failed' ? <Refused messages={p.messages} account={intent?.accountNumber} /> : <Stored intent={p.intent} />}
      {(p.kind === 'reviewed' || p.kind === 'reviewing') && p.note ? <Alert text={p.note} testID="ticket-note" /> : null}
      {p.kind === 'reviewed' || p.kind === 'sending' ? (
        <>
          {p.intent.warnings.map((w, n) => (
            <Alert key={n} text={w.message} />
          ))}
          <span className="grow" />
          <Standing sending={p.kind === 'sending'} />
          {gate.canTrade || p.kind === 'sending' ? <SendButton phase={p} canSend={gate.canTrade} onSend={() => void send()} testID="ticket-send" /> : <Why text={gate.reason ?? 'Trading is off.'} />}
        </>
      ) : null}
      {p.kind === 'reviewing' ? (
        <>
          <span className="grow" />
          <span className="tkNote"> </span>
          <div className="tkWait">
            <LateSpinner />
          </div>
        </>
      ) : null}
      {p.kind === 'failed' ? (
        <button type="button" className="tkMain" onClick={edit} data-testid="ticket-edit">
          Edit the order
        </button>
      ) : null}
    </div>
  )
}

/** What the server stored, in rows; in its own lines where those cannot be told apart (lib/reviewWords.ts). `terms`: over them, where no head says them. */
export function Stored({ intent: i, terms }: { intent: OrderIntent; terms?: true }) {
  const w = reviewWords(i)
  return (
    <div className="tkRows tkPair">
      {terms && w ? <span className="tkTerms2 tkWhole">{w.terms}</span> : null}
      <div className="tkWhole" data-testid="review-summary">
        {w ? (
          <>
            {w.rows.map((x) => (
              <Row key={`${x.label} ${x.value}`} k={x.label} v={x.value} cls={x.tone} />
            ))}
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
      <Row k="Account" v={w?.account ?? `${i.accountNumber}, ${envLabel(i.env).toLowerCase()}`} />
    </div>
  )
}

/** The same rows before their figures came: nothing moves when they do. */
function Asked({ draft: d }: { draft: TicketDraft }) {
  const { takeProfit, stopLoss } = d.orderType === 'Market' ? {} : (d.bracket ?? {})
  const labels = [...(d.legs.length > 1 ? d.legs.map(() => 'Leg') : []), ...(takeProfit ? ['Take profit'] : []), ...(stopLoss ? ['Stop loss'] : []), 'Buying power', 'New buying power', 'Fees', 'Account']
  return (
    <div className="tkRows tkPair">
      {labels.map((k, n) => (
        <Row key={n} k={k} v={<span className="tkBar" />} />
      ))}
    </div>
  )
}

function Refused({ messages, account }: { messages: string[]; account?: string }) {
  return (
    <div className="tkRows">
      {messages.map((m, n) => (
        <span key={n} className="tkSaid down">
          {plainWords(m)}
        </span>
      ))}
      <span className="tkNote">{`Not sent${account ? `, account ${tail(account)}` : ''}`}</span>
    </div>
  )
}

/** Longer than a send takes on a good connection. */
const QUICK_MS = 3000

/** Above the button. One being sent may be out already, so it never says that it is not. */
function Standing({ sending }: { sending: boolean }) {
  const [slow, setSlow] = useState(false)
  useEffect(() => {
    if (!sending) return
    const timer = setTimeout(() => setSlow(true), QUICK_MS)
    return () => {
      clearTimeout(timer)
      setSlow(false)
    }
  }, [sending])
  return (
    <span className="tkNote" data-testid="ticket-standing">
      {!sending ? 'Review passed, not sent yet' : slow ? 'Being sent, outcome not known yet' : 'Review passed, being sent'}
    </span>
  )
}

/** The order in the words it was sent with; once it was changed, on the terms it has now, from the record Orders shows. */
function SentOrder({ phase: p }: { phase: Sent }) {
  const now = orderNow(p.intent, { orders: useStore(everyOrder), intents: useStore(intents) })
  return <>{signedWords(now ? { ...p, label: describeChanged(p.intent, now) } : p).replaceAll(' · ', ', ')}</>
}

export const sentTitle = ({ intent: { outcome, gone } }: Sent) => (outcome === 'pending' ? 'Being sent' : outcome === 'unknown' || outcome === 'reviewed' || gone ? 'No answer yet' : 'Sent')

/** It went out. Until its outcome is known this can only be looked at, and checked. */
export function TicketSent({ phase: p, part }: { phase: Sent; part: RefObject<HTMLDivElement | null> }) {
  const [asking, setAsking] = useState(false)
  const { intent } = p
  const check = async () => {
    setAsking(true)
    try {
      await recheck(intent)
    } catch (e) {
      console.warn('intents.recheck', e)
    }
    setAsking(false)
  }
  return (
    <div ref={part} className="tkPart tkReview" data-testid="ticket-result">
      <span className="tkSaid" data-testid="ticket-result-order">
        <SentOrder phase={p} />
      </span>
      <IntentOutcome intent={intent} testID="ticket-outcome" />
      {intent.outcome === 'reviewed' && p.note ? <span className="tkNote">{plainWords(p.note)}</span> : null}
      <span className="grow" />
      <div className="tkRow">
        {intent.outcome === 'unknown' && !intent.gone ? (
          <button type="button" className="tkMain" disabled={asking} onClick={() => void check()} data-testid="ticket-check">
            Check now
          </button>
        ) : null}
        <NewOrder />
      </div>
    </div>
  )
}

const NewOrder = () => (
  <button
    type="button"
    className="tkMain tkPlain"
    data-testid="ticket-new"
    onClick={() => {
      haptic.select()
      startFollowed()
    }}
  >
    New order
  </button>
)

// An order action as the server stored it: what it will send (review) and
// what became of it. Used by the ticket, price changes and the Orders screen.
import { plainWords } from '@tasty-desk/core/orderWords'
import type { OrderIntent } from '@tasty-desk/core/types'
import { One } from 'one'
import * as UI from 'one/ui'
import { everyOrder } from '../lib/data'
import { biometry } from '../lib/device'
import { money } from '../lib/format'
import { haptic } from '../lib/haptics'
import { intents, outcomeOf } from '../lib/intents'
import { tail } from '../lib/orderFlow'
import { useStore } from '../lib/store'
import type { Phase } from '../lib/ticketMachine'
import { pt } from '../lib/textScale'
import { ActButton } from './ActButton'
import { Glyph } from './Glyph'

const TONE = { ok: 'up', wait: 'accent', bad: 'down' } as const

/** A passing review: every leg and setting the server will send, warnings, and what a dry run said of buying power and fees (a cancel has none). */
export function IntentReview({ intent: i }: { intent: OrderIntent }) {
  const r = i.dryRun
  return (
    <>
      <div data-testid="review-summary">
        <Summary intent={i} />
      </div>
      {r ? (
        <div className="row" style={{ gap: 18, flexWrap: 'wrap' }}>
          <Kv k="BP effect" v={money(r.buyingPowerChange)} />
          <Kv k="New BP" v={money(r.newBuyingPower)} />
          <Kv k="Fees" v={money(r.fees)} />
          {r.marginChange !== undefined ? <Kv k="Margin" v={money(r.marginChange)} /> : null}
        </div>
      ) : null}
      <Warnings intent={i} />
    </>
  )
}

/** What the server stored, line by line, with every contract by its name: the words that are signed say it the same. A cancel lists whole orders, each over several lines, so those stand further apart. */
export function Summary({ intent: i }: { intent: OrderIntent }) {
  return (
    <div className="col" style={{ gap: i.operation === 'cancel' ? 8 : 3 }}>
      {i.summary.map((l, n) => (
        <span key={n} style={{ fontSize: pt(15), fontWeight: 500 }}>
          {plainWords(l).replaceAll(' · ', ', ')}
        </span>
      ))}
    </div>
  )
}

export function Warnings({ intent, shown }: { intent: OrderIntent; shown?: readonly string[] }) {
  return (
    <>
      {intent.warnings.map((w, n) => shown?.includes(`Warning: ${w.message}`) ? null : (
        <span key={n} className="accent" style={{ fontSize: pt(15) }}>
          {plainWords(w.message)}
        </span>
      ))}
    </>
  )
}

const SIGNS = { 'Face ID': 'faceid', 'Touch ID': 'touchid', 'Optic ID': 'opticid' } as const
/** What the press does, by what is signed. */
const DOES: Record<OrderIntent['operation'], string> = { place: 'Send', bracket: 'Send', replace: 'Change', cancel: 'Confirm' }

/**
 * Signs and sends what was reviewed. Under what it does it says every part of
 * it, in the words Face ID / Touch ID shows, and stands right under the review
 * in the same scroll area: whoever reaches it has the review in view or
 * scrolled past it. `text` replaces those words where the review itself
 * already lists them. Buying and selling are told apart by the words.
 */
export function SendButton({ phase, canSend, onSend, testID, text }: { phase: Extract<Phase, { kind: 'reviewed' | 'sending' }>; canSend: boolean; onSend: () => void; testID: string; text?: string }) {
  const { label, intent } = phase
  const sending = phase.kind === 'sending'
  const { name } = biometry()
  return (
    <ActButton
      terms={`${intent.id} ${text ?? label}`}
      data-testid={testID}
      className={canSend ? 'sendBtn' : 'sendBtn sendOff'}
      disabled={!canSend || sending}
      onAct={() => {
        haptic.tap('medium')
        One.Keyboard.dismiss()
        onSend()
      }}
    >
      <span className="sendDoes">
        {sending ? <UI.Spinner size="regular" /> : canSend ? <Glyph name={name in SIGNS ? SIGNS[name as keyof typeof SIGNS] : 'lock.fill'} size={18} tone="ink" /> : null}
        <span>{sending ? 'Sending' : canSend ? `${DOES[intent.operation]} with ${name}` : 'Trading is off'}</span>
      </span>
      <span className="sendSub">{`${(text ?? label).replaceAll(' · ', ', ')}, account ${tail(intent.accountNumber)}`}</span>
    </ActButton>
  )
}

/** What became of it, followed through every later change of its order. */
export function IntentOutcome({ intent, testID }: { intent: OrderIntent; testID?: string }) {
  const orders = useStore(everyOrder)
  const known = useStore(intents)
  const o = outcomeOf(intent, { orders, intents: known })
  return (
    <span className={TONE[o.tone]} style={{ fontSize: pt(12.5), fontWeight: 600 }} data-testid={testID}>
      {o.text}
    </span>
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

// An order action as the server stored it: what it will send (review) and
// what became of it. Used by the ticket, price changes and the Orders screen.
import type { OrderIntent } from '@tasty-desk/core/types'
import { money } from '../lib/format'
import { outcomeOf } from '../lib/intents'

const TONE = { ok: 'up', wait: 'accent', bad: 'down' } as const

/** A passing review: every leg and setting the server will send, buying power, fees, warnings. */
export function IntentReview({ intent: i }: { intent: OrderIntent }) {
  const r = i.dryRun
  return (
    <>
      <div className="col" style={{ gap: 3 }} data-testid="review-summary">
        {i.summary.map((l, n) => (
          <span key={n} className="mono" style={{ fontSize: 12 }}>
            {l}
          </span>
        ))}
      </div>
      <div className="row" style={{ gap: 18, flexWrap: 'wrap' }}>
        <Kv k="BP effect" v={money(r?.buyingPowerChange)} />
        <Kv k="New BP" v={money(r?.newBuyingPower)} />
        <Kv k="Fees" v={money(r?.fees)} />
        {r?.marginChange !== undefined ? <Kv k="Margin" v={money(r.marginChange)} /> : null}
      </div>
      {i.warnings.map((w, n) => (
        <span key={n} className="accent" style={{ fontSize: 12 }}>
          {w.message}
        </span>
      ))}
    </>
  )
}

export function IntentOutcome({ intent, testID }: { intent: OrderIntent; testID?: string }) {
  const o = outcomeOf(intent)
  return (
    <span className={TONE[o.tone]} style={{ fontSize: 12.5, fontWeight: 600 }} data-testid={testID}>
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

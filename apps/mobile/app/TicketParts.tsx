// What the ticket, a review, a change and a cancel are laid out with.
import type { OrderIntent } from '@tasty-desk/core/types'
import type { ReactNode } from 'react'
import { money } from '../lib/format'
import { plainWords } from '../lib/ticket'
import { Glyph } from './Glyph'

export function Row({ k, v, cls = '', testID }: { k: string; v: ReactNode; cls?: string; testID?: string }) {
  return (
    <div className="tkLine">
      <span className="muted">{k}</span>
      <span className={`tkLineV ${cls}`} data-testid={testID}>
        {v}
      </span>
    </div>
  )
}

/** What a dry run said of buying power and fees. A cancel has none. */
export function Figures({ intent }: { intent: OrderIntent }) {
  const r = intent.dryRun
  if (!r) return null
  return (
    <>
      <Row k="Buying power" v={money(r.buyingPowerChange)} testID="review-bp-effect" />
      <Row k="New buying power" v={money(r.newBuyingPower)} testID="review-new-bp" />
      <Row k="Fees" v={money(r.fees)} testID="review-fees" />
          {r.marginChange !== undefined ? <Row k="Margin" v={money(r.marginChange)} testID="review-margin" /> : null}
    </>
  )
}

export function Alert({ text, testID }: { text: string; testID?: string }) {
  return (
    <div className="tkAlert">
      <Glyph name="exclamationmark.triangle.fill" size={14} tone="accent" />
      <span className="accent grow" data-testid={testID}>
        {plainWords(text)}
      </span>
    </div>
  )
}

export function Why({ text }: { text: string }) {
  return (
    <span className="tkWhy" data-testid="trade-disabled-reason">
      {text}
    </span>
  )
}

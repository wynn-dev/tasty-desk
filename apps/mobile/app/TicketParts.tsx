// What the ticket, a review, a change and a cancel are laid out with.
import type { OrderIntent } from '@tasty-desk/core/types'
import * as UI from 'one/ui'
import { useEffect, useState, type ReactNode } from 'react'
import { money } from '../lib/format'
import { tail } from '../lib/orderFlow'
import { plainWords, type ShownEnv } from '../lib/ticket'
import { EnvTag } from './bits'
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

/** Most answers are here sooner than this: a spinner would only flash. */
const LATE_MS = 300

export function LateSpinner() {
  const [late, setLate] = useState(false)
  useEffect(() => {
    const timer = setTimeout(() => setLate(true), LATE_MS)
    return () => clearTimeout(timer)
  }, [])
  return late ? <UI.Spinner size="regular" /> : null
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

/** The head of a sheet that changes or cancels an order. */
export function SheetHead({ title, env, account, children }: { title: string; env: ShownEnv; account?: string; children?: ReactNode }) {
  return (
    <div className="tkAsk tkHead">
      <div className={account ? 'tkHeadIn tkHeadWraps' : 'tkHeadIn'}>
        <UI.Sheet.Title style={{ margin: 0, padding: 0 }}>
          <span className="tkTitle">{title}</span>
        </UI.Sheet.Title>
        <EnvTag env={env} />
        <span className="grow" />
        {account ? <span className="tkNote">{`Account ${tail(account)}`}</span> : null}
        {children}
      </div>
    </div>
  )
}

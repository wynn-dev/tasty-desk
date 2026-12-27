import { quoteMid } from '@tasty-desk/core/orders'
import type { AgentApproval, Instrument, OrderIntent } from '@tasty-desk/core/types'
import { useEffect, useState } from 'react'
import { call } from '../lib/conn'
import { everyOrder } from '../lib/data'
import { money, px } from '../lib/format'
import { tail } from '../lib/orderFlow'
import { useFresh, useQuote } from '../lib/quotes'
import { useStore } from '../lib/store'
import { useQuoteSubs } from '../lib/subs'
import { approvalQuote, distance } from './approvalQuote'
import { Glyph } from './Glyph'
import { Row } from './TicketParts'

// The server's spelling of the contract may differ from the live feed's.
export function useApprovalMarket(intent?: OrderIntent) {
  const quote = approvalQuote(intent, useStore(everyOrder))
  const symbol = quote?.symbol
  const [resolved, setResolved] = useState<{ symbol: string; instrument: Instrument }>()
  useEffect(() => {
    if (!symbol) return
    let current = true
    void call('symbols.resolve', { input: symbol }).then(
      (instrument) => { if (current) setResolved({ symbol, instrument }) },
      () => {} // ancillary quote unavailable, the review remains the server’s
    )
    return () => { current = false }
  }, [symbol])
  return { instrument: resolved && resolved.symbol === symbol ? resolved.instrument : undefined, level: quote?.level, underlying: quote?.underlying }
}

function Quote({ instrument, level, underlying }: ReturnType<typeof useApprovalMarket>) {
  const key = instrument?.streamerSymbol
  useQuoteSubs([key])
  const quote = useQuote(key)
  const fresh = useFresh(key)
  const last = fresh ? quoteMid(quote) : undefined
  const away = distance(last, level)
  const value = last === undefined ? '–' : px(last, instrument?.tickSize)
  return <Row k={underlying ? 'Underlying mark' : 'Mark'} v={away ? `${value}, ${away} vs order` : value} />
}

function Warning({ text }: { text: string }) {
  return (
    <div className="tkAlert" style={{ backgroundColor: 'var(--accent-dim)', borderRadius: 12, padding: 12 }}>
      <Glyph name="exclamationmark.triangle.fill" size={15} tone="accent" />
      <span className="accent grow" style={{ fontWeight: 500 }}>{text}</span>
    </div>
  )
}

/** Keep the server’s words whole. Only match complete warnings, never parse a line for its meaning. */
export function ApprovalDetails({ a, intent, market }: { a: AgentApproval; intent?: OrderIntent; market: ReturnType<typeof useApprovalMarket> }) {
  const dry = intent?.dryRun
  const warnings = intent?.warnings.map((w) => w.message) ?? []
  const isWarning = (line: string) => warnings.some((w) => line === w || line === `Warning: ${w}`)
  // Only the trailing warning block moves below the figures. An unfamiliar
  // review still reads in the order the server wrote it.
  const split = a.lines.findLastIndex((line) => !isWarning(line)) + 1
  const lines = a.lines.slice(0, split)
  const alerts = a.lines.slice(split)
  const account = `Account ${a.accountNumber}`
  const hasAccount = lines.includes(account) || lines.includes(`${account} · ${a.env}`)
  for (const w of warnings) {
    if (!a.lines.includes(w) && !a.lines.includes(`Warning: ${w}`)) alerts.push(w)
  }
  return (
    <div className="col" style={{ flex: 'none', gap: 10, overflowWrap: 'anywhere' }}>
      <div className="col" style={{ gap: 3 }}>
        {lines.map((line, i) => isWarning(line) ? <Warning key={i} text={line} /> : (
          <span key={i} style={{ textWrap: 'balance' }} className={i === 0 ? 'tkTitle tkTitleBig' : i === 1 ? 'tkTitle' : intent?.summary.includes(line) ? 'tkNote' : 'tkSaid'}>
            {line}
          </span>
        ))}
      </div>
      <div className="tkRows">
        {a.accountNumber && !hasAccount ? <Row k="Account" v={tail(a.accountNumber)} /> : null}
        {dry && !lines.includes(`Buying power effect ${money(dry.buyingPowerChange)}`) ? <Row k="Buying power" v={money(dry.buyingPowerChange)} /> : null}
        {dry?.newBuyingPower !== undefined ? <Row k="New buying power" v={money(dry.newBuyingPower)} /> : null}
        {dry ? <Row k="Fees" v={money(dry.fees)} /> : null}
      </div>
      {alerts.map((text, i) => <Warning key={i} text={text} />)}
      {intent && intent.operation !== 'cancel' ? <Quote {...market} /> : null}
    </div>
  )
}

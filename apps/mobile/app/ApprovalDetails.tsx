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
import { pt } from '../lib/textScale'
import { plainWords } from '../lib/ticket'
import { approvalQuote, distance } from './approvalQuote'
import { Warnings } from './IntentView'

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
  return (
    <div className="row" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 6 }}>
      <span className="muted">{underlying ? 'Underlying mark' : 'Mark'}</span>
      <span>{last === undefined ? '–' : px(last, instrument?.tickSize)}{away ? `, ${away} vs order` : ''}</span>
    </div>
  )
}

/** Keep all of the server's lines in order. Never infer the request from the symbol being charted. */
export function ApprovalDetails({ a, intent, market }: { a: AgentApproval; intent?: OrderIntent; market: ReturnType<typeof useApprovalMarket> }) {
  const dry = intent?.dryRun
  return (
    <div className="col" style={{ flex: 'none', gap: 7, fontSize: pt(15), fontWeight: 500, overflowWrap: 'anywhere' }}>
      <span className="muted">{plainWords(a.title)}</span>
      {a.lines.map((line, i) => (
        <span key={i} style={i === 0 ? { fontSize: pt(23), fontWeight: 600 } : undefined} className={line.startsWith('Warning:') ? 'accent' : undefined}>
          {plainWords(line).replaceAll(' · ', ', ')}
        </span>
      ))}
      {a.accountNumber && !a.lines.some((l) => l.startsWith(`Account ${a.accountNumber}`)) ? <span>Account {tail(a.accountNumber)}</span> : null}
      {dry ? (
        <div className="row" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 6 }}>
          {!a.lines.some((l) => l.startsWith('Buying power effect ')) ? <span>Buying power {money(dry.buyingPowerChange)}</span> : null}
          <span>Fees {money(dry.fees)}</span>
        </div>
      ) : null}
      {intent && intent.operation !== 'cancel' ? <Quote {...market} /> : null}
      {intent ? <Warnings intent={intent} shown={a.lines} /> : null}
    </div>
  )
}

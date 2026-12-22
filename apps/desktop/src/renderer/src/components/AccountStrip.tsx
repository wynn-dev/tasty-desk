import { useMemo } from 'react'
import { fmtMoney, signClass } from '../format'
import { useAccount, useStatus } from '../store/app'
import { getQuote, useThrottledQuotes } from '../store/quotes'
import { pnl } from '../panels/Positions'

/** Title-bar account summary, like the account line on a TWS desk. */
export function AccountStrip() {
  const status = useStatus()
  const { balances, positions, selected } = useAccount()
  const syms = useMemo(() => positions.map((p) => p.streamerSymbol ?? ''), [positions])
  useThrottledQuotes(syms, 1000)
  let day = 0
  let open = 0
  for (const p of positions) {
    const r = pnl(p, getQuote(p.streamerSymbol))
    day += r.day ?? 0
    open += r.open ?? 0
  }
  if (!status) return <div className="titlebar" />
  const env = status.env === 'production' ? 'LIVE' : status.env === 'sandbox' ? 'SANDBOX' : status.env === 'mock' ? 'SIMULATOR' : 'UNKNOWN'
  const items: [string, string, string?][] = balances
    ? [
        ['Net liq', fmtMoney(balances.netLiq)],
        ['Day P&L', fmtMoney(day), signClass(day)],
        ['Unrealized', fmtMoney(open), signClass(open)],
        ['Cash', fmtMoney(balances.cash)],
        ['Option BP', fmtMoney(balances.derivativeBp)],
        ['Stock BP', fmtMoney(balances.equityBp)],
        ['Excess', fmtMoney(balances.maintenanceExcess), balances.maintenanceExcess < 0 ? 'down' : undefined]
      ]
    : []
  return (
    <div className="titlebar">
      <span className="brand">Tasty Desk</span>
      <span className={`env-tag env-tag-${status.env}`}>{env}</span>
      {selected && <span className="acct mono">{selected}</span>}
      {/* Most important first: a number that does not fit whole is not shown (the Account panel has them all). */}
      <div className="kvs">
        {items.map(([k, v, cls]) => (
          <span className="kv" key={k}>
            <span>{k}</span>
            <b className={cls}>{v}</b>
          </span>
        ))}
      </div>
    </div>
  )
}

import { useMemo } from 'react'
import { Empty, Toolbar } from '../components/common'
import { fmtMoney, signClass } from '../format'
import { useAccount } from '../store/app'
import { getQuote, useThrottledQuotes } from '../store/quotes'
import { pnl } from './Positions'
import type { PanelProps } from './types'

export function Account(_: PanelProps) {
  const { balances, positions, selected, accounts } = useAccount()
  const syms = useMemo(() => positions.map((p) => p.streamerSymbol ?? ''), [positions])
  useThrottledQuotes(syms, 500)
  let day = 0
  let open = 0
  for (const p of positions) {
    const r = pnl(p, getQuote(p.streamerSymbol))
    day += r.day ?? 0
    open += r.open ?? 0
  }
  const acct = accounts.find((a) => a.accountNumber === selected)
  if (!balances) return <Empty>No account data yet</Empty>
  const rows: [string, number, string?][] = [
    ['Net liquidating value', balances.netLiq],
    ['Day P/L (marks)', day, signClass(day)],
    ['Open P/L', open, signClass(open)],
    ['Cash', balances.cash],
    ['Equity buying power', balances.equityBp],
    ['Derivative buying power', balances.derivativeBp],
    ['Day-trading buying power', balances.dayTradingBp],
    ['Maintenance requirement', balances.maintenanceReq],
    ['Maintenance excess', balances.maintenanceExcess, signClass(balances.maintenanceExcess)],
    ['Pending cash', balances.pendingCash]
  ]
  return (
    <div className="panel">
      <Toolbar>
        <b>{selected}</b>
        <span className="muted">
          {acct?.nickname} {acct?.accountType ? `· ${acct.accountType}` : ''} {acct?.marginOrCash ? `· ${acct.marginOrCash}` : ''}
        </span>
      </Toolbar>
      <div className="scroll">
        <table className="grid kv">
          <tbody>
            {rows.map(([k, v, cls]) => (
              <tr key={k}>
                <td>{k}</td>
                <td className={`num ${cls ?? ''}`}>{fmtMoney(v)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}

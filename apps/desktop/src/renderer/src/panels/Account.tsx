import { tasty } from '../api'
import { Empty, Toolbar } from '../components/common'
import { openMenu, tableKeys } from '../components/ContextMenu'
import { fmtMoney, signClass } from '../format'
import { useAccount } from '../store/app'
import { usePositionTotals } from '../store/positionTotals'
import { cellText, copyTableItems } from '../tableText'
import type { PanelProps } from './types'

export function Account(_: PanelProps) {
  const { balances, positions, closedToday, selected, accounts } = useAccount()
  const { day, open, waiting } = usePositionTotals(positions, closedToday, 500)
  const acct = accounts.find((a) => a.accountNumber === selected)
  if (!balances) return <Empty>No account data yet</Empty>
  const rows: [string, number | undefined, string?, string?][] = [
    ['Net liquidating value', balances.netLiq],
    ['Day P/L (marks)', day, signClass(day), waiting],
    ['Open P/L', open, signClass(open), waiting],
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
        <table className="grid kv" {...tableKeys}>
          <tbody>
            {rows.map(([k, v, cls, old]) => (
              <tr key={k} tabIndex={-1} title={old} onContextMenu={(e) => openMenu(e, (row) => ({ title: k, items: [{ label: 'Copy value', act: () => tasty.copyText(cellText(row!.querySelector('.num')!.textContent!)) }, ...copyTableItems(row)] }))}>
                <td>{k}</td>
                <td className={`num ${cls ?? ''}${old ? ' not-current' : ''}`}>{fmtMoney(v)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}

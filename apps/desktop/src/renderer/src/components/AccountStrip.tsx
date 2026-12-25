import { fmtMoney, signClass } from '../format'
import { useAccount, useStatus } from '../store/app'
import { usePositionTotals } from '../store/positionTotals'

/** Title-bar account summary, like the account line on a TWS desk. */
export function AccountStrip() {
  const status = useStatus()
  const { balances, positions, closedToday, selected } = useAccount()
  const { day, open, waiting } = usePositionTotals(positions, closedToday, 1000)
  if (!status) return <div className="titlebar" />
  const env = status.env === 'production' ? 'LIVE' : status.env === 'sandbox' ? 'SANDBOX' : status.env === 'mock' ? 'SIMULATOR' : 'UNKNOWN'
  const items: [string, string, string?, string?][] = balances
    ? [
        ['Net liq', fmtMoney(balances.netLiq)],
        ['Day P&L', fmtMoney(day), signClass(day), waiting],
        ['Unrealized', fmtMoney(open), signClass(open), waiting],
        ['Cash', fmtMoney(balances.cash)],
        ['Option BP', fmtMoney(balances.derivativeBp)],
        ['Stock BP', fmtMoney(balances.equityBp)],
        ['Excess', fmtMoney(balances.maintenanceExcess), (balances.maintenanceExcess ?? 0) < 0 ? 'down' : undefined]
      ]
    : []
  return (
    <div className="titlebar">
      <span className="brand">Tasty Desk</span>
      <span className={`env-tag env-tag-${status.env}`}>{env}</span>
      {selected && <span className="acct mono">{selected}</span>}
      {/* Most important first: a number that does not fit whole is not shown (the Account panel has them all). */}
      <div className="kvs">
        {items.map(([k, v, cls, old]) => (
          <span className="kv" key={k} title={old}>
            <span>{k}</span>
            <b className={`${cls ?? ''}${old ? ' not-current' : ''}`}>{v}</b>
          </span>
        ))}
      </div>
    </div>
  )
}

// The system's accessory above the tab bar: the followed symbol on every tab.
import { nameOf } from '@tasty-desk/core/symbols'
import { useRouter } from 'one'
import { tradeSheet } from './ChartScreen'
import { useDark } from './theme'
import { dayChange, dir, pct, px } from '../lib/format'
import { dayChangePct } from '../lib/format'
import { useQuote } from '../lib/quotes'
import { ui } from '../lib/state'
import { useStore } from '../lib/store'
import { useQuoteSubs } from '../lib/subs'
import './theme.css'

export function SymbolBar({ inline }: { inline: boolean }) {
  const router = useRouter()
  const inst = useStore(ui, (s) => s.symbol)
  const q = useQuote(inst.streamerSymbol)
  useQuoteSubs([inst.streamerSymbol])
  return (
    <div className={useDark() ? 'td' : 'td td-light'} style={{ background: 'transparent', flexDirection: 'row', alignItems: 'center', padding: '0 6px 0 16px', gap: 10, boxSizing: 'border-box' }} data-testid="symbol-bar">
      <button type="button" style={{ display: 'flex', flex: 1, alignItems: 'center', gap: 10, height: '100%', border: 0, background: 'transparent' }} onClick={() => router.navigate('/chart')} data-testid="symbol-bar-chart">
        <span className="sym" style={{ fontSize: 15 }}>{nameOf(inst.symbol, inst.instrumentType)}</span>
        <span className="strong" style={{ fontSize: 15 }}>{px(q?.last)}</span>
        {inline ? null : <span className={dir(dayChange(q))}>{pct(dayChangePct(q))}</span>}
      </button>
      <button
        type="button"
        style={{ height: 36, padding: '0 16px', border: 0, borderRadius: 18, background: 'var(--accent)', color: 'var(--accent-ink)', fontWeight: 600, fontSize: 14 }}
        data-testid="symbol-bar-trade"
        onClick={() => {
          router.navigate('/chart')
          tradeSheet.set(true)
        }}
      >
        Trade
      </button>
    </div>
  )
}

// What the bar opens over any tab.
import { barSheet } from '../lib/nav'
import { ui } from '../lib/state'
import { useStore } from '../lib/store'
import { QuoteStats } from './QuoteStats'
import { TallSheet } from './SheetBody'
import { SymbolSearch } from './SymbolSearch'

const close = () => barSheet.set(null)

export function BarSheets() {
  const sheet = useStore(barSheet)
  const symbol = useStore(ui, (s) => s.symbol)
  return (
    <>
      <SymbolSearch open={sheet === 'find'} mode="select" onClose={close} />
      <TallSheet open={sheet === 'details'} title={symbol.symbol} share={0.5} onClose={close} testID="quote-details">
        <QuoteStats inst={symbol} />
      </TallSheet>
    </>
  )
}

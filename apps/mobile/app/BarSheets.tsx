// What the bar opens over any tab.
import { barSheet } from '../lib/nav'
import { ui } from '../lib/state'
import { useStore } from '../lib/store'
import { FindSheet } from './FindSheet'
import { QuoteStats } from './QuoteStats'
import { TallSheet } from './SheetBody'

const close = () => barSheet.set(null)

export function BarSheets() {
  const sheet = useStore(barSheet)
  const symbol = useStore(ui, (s) => s.symbol)
  return (
    <>
      <FindSheet open={sheet === 'find'} onClose={close} />
      <TallSheet open={sheet === 'details'} title={symbol.symbol} share={0.5} onClose={close} testID="quote-details">
        <QuoteStats inst={symbol} />
      </TallSheet>
    </>
  )
}

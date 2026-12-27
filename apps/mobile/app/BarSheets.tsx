// What the bar opens over any tab.
import { barSheet } from '../lib/nav'
import { ui } from '../lib/state'
import { useStore } from '../lib/store'
import { FindSheet } from './FindSheet'
import { QuoteDetails } from './QuoteDetails'

const close = () => barSheet.set(null)

export function BarSheets() {
  const sheet = useStore(barSheet)
  const symbol = useStore(ui, (s) => s.symbol)
  return (
    <>
      <FindSheet open={sheet === 'find'} onClose={close} />
      <QuoteDetails inst={symbol} open={sheet === 'details'} onClose={close} />
    </>
  )
}

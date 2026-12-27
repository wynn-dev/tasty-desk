// The Chart tab: the followed symbol's chart, with the watchlist beside it
// where there is room. Indicators and drawing are in the navigation bar.
import { Desk } from './Desk'
import { BarItems, useChartItems } from './header'
import { Watchlist } from './Watchlist'

export function ChartScreen() {
  const items = useChartItems()
  return (
    <>
      <BarItems options={{ unstable_headerRightItems: () => items }} />
      <Desk tab="chart" under own={<Watchlist dense />} />
    </>
  )
}

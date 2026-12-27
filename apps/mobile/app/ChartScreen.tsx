// The Chart tab: the followed symbol's chart, with the watchlist beside it
// where there is room. Indicators and drawing are in the navigation bar.
import { Stack } from 'one'
import { chartHere } from '../lib/chartHere'
import { useStore } from '../lib/store'
import { Desk } from './Desk'
import { Watchlist } from './Watchlist'

export function ChartScreen() {
  const chart = useStore(chartHere)
  return (
    <>
      <Stack.Screen
        options={{
          unstable_headerRightItems: () =>
            chart
              ? [
                  { type: 'button', label: 'Indicators', identifier: 'chart-indicators', icon: { type: 'sfSymbol', name: 'function' }, onClick: chart.openIndicators },
                  { type: 'button', label: chart.drawing ? 'Stop drawing' : 'Draw', identifier: 'chart-draw', selected: chart.drawing, icon: { type: 'sfSymbol', name: 'pencil.and.scribble' }, onClick: chart.draw }
                ]
              : []
        }}
      />
      <Desk tab="chart" under own={<Watchlist dense />} />
    </>
  )
}

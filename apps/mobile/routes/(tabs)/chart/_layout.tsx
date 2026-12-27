import { Stack } from 'one'
import { TabStack, useTitle } from '../../../app/header'
import { windowShape } from '../../../app/reserve'
import { chooseLayout } from '../../../lib/layout'
import { ticketOpen } from '../../../lib/nav'
import { ui } from '../../../lib/state'
import { useStore } from '../../../lib/store'

/** The watchlist's name while one stands at the left. Alone, the chart's legend says what it is. */
function useListName() {
  const name = useStore(ui, (s) => (s.chartFullscreen ? '' : s.watchlist))
  const ticket = useStore(ticketOpen)
  const listed = useStore(windowShape, (w) => {
    const layout = w && chooseLayout(w)
    return layout?.mode === 'desk' && layout.columns === 3
  })
  return listed && !ticket ? name : ''
}

export default function ChartLayout() {
  return (
    <TabStack>
      <Stack.Screen name="index" options={useTitle(useListName())} />
    </TabStack>
  )
}

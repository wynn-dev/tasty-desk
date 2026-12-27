// The Lists tab: the watchlists, with the followed symbol's chart beside them
// where there is room. Without that a tap opens the chart.
import { chooseLayout } from '../lib/layout'
import { Desk } from './Desk'
import { useWindowShape } from './reserve'
import { Watchlist } from './Watchlist'

export function ListsScreen() {
  const alone = chooseLayout(useWindowShape()).mode === 'compact'
  return <Desk tab="lists" under own={<Watchlist openTab={alone ? 'chart' : undefined} />} />
}

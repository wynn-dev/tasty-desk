import { useIsFocused } from 'one'
import { search } from '../lib/search'
import { selectSymbol } from '../lib/state'
import { useStore } from '../lib/store'
import { Desk } from './Desk'
import { BarItems } from './header'
import { SearchResults } from './SymbolSearch'

export function SearchScreen() {
  const focused = useIsFocused()
  const { query, submit } = useStore(search)
  return (
    <>
      <BarItems />
      <Desk tab="search" own={
        focused ? <SearchResults query={query} submit={submit} showAdd onSelect={inst => selectSymbol(inst, 'chart')} /> : null
      } />
    </>
  )
}

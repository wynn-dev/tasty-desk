import { Stack, useIsFocused } from 'one'
import { useState } from 'react'
import { selectSymbol } from '../lib/state'
import { Desk } from './Desk'
import { SearchResults } from './SymbolSearch'

export function SearchScreen() {
  const focused = useIsFocused()
  const [query, setQuery] = useState('')
  const [submit, setSubmit] = useState(0)
  return (
    <>
      <Stack.Screen options={{
        headerSearchBarOptions: {
          placeholder: 'Symbol or company',
          autoFocus: true,
          autoCapitalize: 'characters',
          hideWhenScrolling: false,
          obscureBackground: false,
          onChange: e => setQuery(e.target.value),
          onCancelButtonPress: () => setQuery(''),
          onSearchButtonPress: e => {
            setQuery(e.nativeEvent.text)
            setSubmit(n => n + 1)
          }
        }
      }} />
      <Desk tab="search" own={
        focused ? <SearchResults query={query} submit={submit} showAdd onSelect={inst => selectSymbol(inst, 'chart')} /> : null
      } />
    </>
  )
}

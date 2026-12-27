import { useIsFocused } from 'one'
import { useEffect, useRef, useState } from 'react'
import { selectSymbol } from '../lib/state'
import { Desk } from './Desk'
import { BarItems } from './header'
import { SearchResults } from './SymbolSearch'

export function SearchScreen() {
  const field = useRef<{
    focus(): void
    blur(): void
    clearText(): void
    setText(text: string): void
    cancelSearch(): void
    toggleCancelButton(show: boolean): void
  } | null>(null)
  const focused = useIsFocused()
  useEffect(() => {
    if (!focused) return
    const t = setTimeout(() => field.current?.focus(), 300)
    return () => clearTimeout(t)
  }, [focused])
  const [query, setQuery] = useState('')
  const [submit, setSubmit] = useState(0)
  return (
    <>
      <BarItems options={{
        headerSearchBarOptions: {
          placeholder: 'Symbol or company',
          ref: field,
          placement: 'stacked',
          allowToolbarIntegration: false,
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

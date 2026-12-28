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
  // The first visit opens the keyboard. Later ones show the last results whole, and a tap on the field opens it:
  // iOS takes it away again when the app asks for it on the way back, though not each time.
  const visited = useRef(false)
  useEffect(() => {
    if (!focused) return
    const first = visited.current ? undefined : setTimeout(() => {
      visited.current = true
      field.current?.focus()
    }, 300)
    return () => {
      clearTimeout(first)
      field.current?.blur()
    }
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

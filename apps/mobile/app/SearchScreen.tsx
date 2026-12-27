// The Search tab: the system's own search field over the app's look-up, with
// the followed symbol's chart beside it where there is room.
import { instrumentTypeOfSymbol, nameOf } from '@tasty-desk/core/symbols'
import { plainWords } from '@tasty-desk/core/orderWords'
import { Stack } from 'one'
import { useEffect, useRef, useState } from 'react'
import { call, conn } from '../lib/conn'
import { haptic } from '../lib/haptics'
import { selectSymbol } from '../lib/state'
import { useStore } from '../lib/store'
import { Empty } from './bits'
import { Desk } from './Desk'

interface Found {
  symbol: string
  description: string
}

export function SearchScreen() {
  const [query, setQuery] = useState('')
  const [results, setResults] = useState<Found[]>([])
  const [error, setError] = useState<string | null>(null)
  const online = useStore(conn, (c) => c.state === 'ready')
  const seq = useRef(0)

  useEffect(() => {
    const n = ++seq.current
    const q = query.trim()
    setError(null)
    if (!q || !online) return setResults([])
    const t = setTimeout(() => {
      call('symbols.search', { query: q })
        .then((r) => n === seq.current && setResults(r.slice(0, 25)))
        .catch(() => n === seq.current && setResults([]))
    }, 140)
    return () => clearTimeout(t)
  }, [query, online])

  async function open(symbol: string) {
    const n = seq.current
    try {
      const inst = await call('symbols.resolve', { input: symbol })
      // typed on meanwhile: not that one any more
      if (n !== seq.current) return
      haptic.success()
      selectSymbol(inst, 'chart')
    } catch (e) {
      if (n !== seq.current) return
      haptic.error()
      setError((e as Error).message)
    }
  }

  const exact = query.trim().toUpperCase()
  const rows = exact && !results.some((r) => r.symbol.toUpperCase() === exact) ? [{ symbol: exact, description: 'Look up exactly this' }, ...results] : results
  return (
    <>
      <Stack.Screen
        options={{
          headerSearchBarOptions: { placeholder: 'AAPL, /ES, SPY 250117C600', autoCapitalize: 'characters', obscureBackground: false, onChange: (e) => setQuery(e.target.value), onSearchButtonPress: () => exact && void open(exact) }
        }}
      />
      <Desk
        tab="search"
        own={
          <div className="col scroll grow" data-testid="search-page">
            {!online ? <Empty>Offline. Search needs the server.</Empty> : null}
            {error ? (
              <span className="down" style={{ padding: '8px 16px' }}>
                {plainWords(error)}
              </span>
            ) : null}
            {online
              ? rows.map((r) => (
                  <button key={r.symbol} type="button" className="tr" style={{ flex: 'none', minHeight: 52, border: 0, width: '100%', columnGap: 12, padding: '0 16px' }} data-testid={`search-result-${r.symbol}`} onClick={() => void open(r.symbol)}>
                    <span className="sym" style={{ minWidth: 90, whiteSpace: 'nowrap' }}>
                      {nameOf(r.symbol, instrumentTypeOfSymbol(r.symbol))}
                    </span>
                    <span className="muted" style={{ flex: 1, textAlign: 'left', overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis' }}>
                      {r.description}
                    </span>
                  </button>
                ))
              : null}
          </div>
        }
      />
    </>
  )
}

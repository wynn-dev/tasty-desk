// The system's own search field, in the search tab. The look-up is the app's.
import { instrumentTypeOfSymbol, nameOf } from '@tasty-desk/core/symbols'
import { Stack, useRouter } from 'one'
import { useEffect, useRef, useState } from 'react'
import { tradeSheet } from '../../../app/ChartScreen'
import { useDark } from '../../../app/theme'
import { call } from '../../../lib/conn'
import { selectSymbol } from '../../../lib/state'
import '../../../app/theme.css'

export default function Search() {
  const router = useRouter()
  const [query, setQuery] = useState('')
  const [results, setResults] = useState<{ symbol: string; description: string }[]>([])
  const seq = useRef(0)

  useEffect(() => {
    const n = ++seq.current
    const q = query.trim()
    if (!q) return setResults([])
    const t = setTimeout(() => {
      call('symbols.search', { query: q })
        .then((r) => n === seq.current && setResults(r.slice(0, 25)))
        .catch(() => n === seq.current && setResults([]))
    }, 140)
    return () => clearTimeout(t)
  }, [query])

  async function open(symbol: string) {
    selectSymbol(await call('symbols.resolve', { input: symbol }))
    tradeSheet.set(false)
    router.navigate('/chart')
  }

  return (
    <>
      <Stack.Screen options={{ headerSearchBarOptions: { placeholder: 'AAPL, /ES, SPY 250117C600', autoCapitalize: 'characters', obscureBackground: false, onChange: (e) => setQuery(e.target.value) } }} />
      <div className={useDark() ? 'td' : 'td td-light'} style={{ overflowY: 'auto' }} data-testid="search-page">
        {results.map((r) => (
          <button key={r.symbol} type="button" className="tr" style={{ flex: 'none', minHeight: 52, border: 0, width: '100%', columnGap: 12 }} data-testid={`result-${r.symbol}`} onClick={() => void open(r.symbol)}>
            <span className="sym" style={{ minWidth: 90 }}>
              {nameOf(r.symbol, instrumentTypeOfSymbol(r.symbol))}
            </span>
            <span className="muted" style={{ flex: 1, textAlign: 'left' }}>
              {r.description}
            </span>
          </button>
        ))}
      </div>
    </>
  )
}

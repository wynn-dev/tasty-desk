// Symbol search with live suggestions (symbols.search, debounced), then
// symbols.resolve for the exact instrument (stocks, ETFs, /futures, options).
import { plainWords } from '@tasty-desk/core/orderWords'
import { instrumentTypeOfSymbol, nameOf } from '@tasty-desk/core/symbols'
import type { Instrument } from '@tasty-desk/core/types'
import { useEffect, useRef, useState } from 'react'
import { call, conn } from '../lib/conn'
import { haptic } from '../lib/haptics'
import { addSymbol } from '../lib/lists'
import { selectSymbol } from '../lib/state'
import { useStore } from '../lib/store'
import { pt } from '../lib/textScale'
import { TallSheet } from './SheetBody'

export function SymbolSearch({
  open,
  onClose,
  list,
  mode = 'add'
}: {
  open: boolean
  onClose: () => void
  list?: string
  /** add to the list, or just switch every panel to the symbol */
  mode?: 'add' | 'select'
}) {
  const [query, setQuery] = useState('')
  const [results, setResults] = useState<{ symbol: string; description: string }[]>([])
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const online = useStore(conn, (c) => c.state === 'ready')
  const seq = useRef(0)
  /** the look-up under way; closing the search drops it */
  const lookUp = useRef(0)

  useEffect(() => {
    if (!open) {
      setQuery('')
      setResults([])
      setError(null)
      setBusy(false)
    }
    return () => void lookUp.current++
  }, [open])

  useEffect(() => {
    const q = query.trim()
    if (!q || !online) {
      setResults([])
      return
    }
    const n = ++seq.current
    const t = setTimeout(() => {
      call('symbols.search', { query: q })
        .then((r) => n === seq.current && setResults(r.slice(0, 25)))
        .catch(() => n === seq.current && setResults([]))
    }, 140)
    return () => clearTimeout(t)
  }, [query, online])

  async function pick(symbol: string) {
    const n = ++lookUp.current
    setBusy(true)
    setError(null)
    try {
      const inst: Instrument = await call('symbols.resolve', { input: symbol })
      if (n !== lookUp.current) return
      haptic.success()
      if (mode === 'add' && list) await addSymbol(list, inst)
      if (n !== lookUp.current) return
      selectSymbol(inst)
      onClose()
    } catch (e) {
      if (n !== lookUp.current) return
      haptic.error()
      setError((e as Error).message)
    } finally {
      if (n === lookUp.current) setBusy(false)
    }
  }

  return (
    <TallSheet
      open={open}
      title={mode === 'add' ? `Add to ${list ?? 'watchlist'}` : 'Symbol'}
      share={0.92}
      onClose={onClose}
      top={
        <div className="section">
          <input
            className="input"
            data-testid="search-input"
            aria-label="Search symbols"
            placeholder="AAPL, /ES, SPY 250117C600…"
            autoCapitalize="characters"
            autoCorrect="off"
            autoFocus
            value={query}
            onChange={(e) => setQuery((e.target as HTMLInputElement).value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && query.trim()) void pick(query.trim().toUpperCase())
            }}
          />
          {!online ? <span className="bannerWarn" style={{ fontSize: pt(12) }}>Offline: search needs the server.</span> : null}
          {error ? <span className="down" style={{ fontSize: pt(12) }}>{plainWords(error)}</span> : null}
        </div>
      }
    >
      {query.trim() && !results.some((r) => r.symbol.toUpperCase() === query.trim().toUpperCase()) ? (
        <ResultRow symbol={query.trim().toUpperCase()} description="Look up exactly this" onPick={pick} busy={busy} />
      ) : null}
      {results.map((r) => (
        <ResultRow key={r.symbol} symbol={r.symbol} description={r.description} onPick={pick} busy={busy} />
      ))}
    </TallSheet>
  )
}

function ResultRow({ symbol, description, onPick, busy }: { symbol: string; description: string; onPick: (s: string) => void; busy: boolean }) {
  return (
    <button
      type="button"
      className="tr"
      style={{ flex: 'none', minHeight: 48, border: 0, borderBottom: '1px solid var(--line)', width: '100%', columnGap: 12, flexWrap: 'wrap' }}
      disabled={busy}
      data-testid={`search-result-${symbol}`}
      onClick={() => onPick(symbol)}
    >
      <span className="sym" style={{ minWidth: 90, whiteSpace: 'nowrap' }}>
        {nameOf(symbol, instrumentTypeOfSymbol(symbol))}
      </span>
      <span className="muted" style={{ flex: `1 1 ${pt(110)}`, textAlign: 'left', fontSize: pt(12), overflow: 'hidden', whiteSpace: 'nowrap' }}>
        {description}
      </span>
    </button>
  )
}

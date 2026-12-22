// Symbol search with live suggestions (symbols.search, debounced), then
// symbols.resolve for the exact instrument (stocks, ETFs, /futures, options).
import type { Instrument } from '@tasty-desk/core/types'
import * as UI from 'one/ui'
import { useEffect, useRef, useState } from 'react'
import { call, conn } from '../lib/conn'
import { haptic } from '../lib/haptics'
import { addSymbol } from '../lib/lists'
import { selectSymbol } from '../lib/state'
import { useStore } from '../lib/store'
import { pt } from '../lib/textScale'
import { useDark } from './theme'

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
  const dark = useDark()

  useEffect(() => {
    if (!open) {
      setQuery('')
      setResults([])
      setError(null)
    }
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
    setBusy(true)
    setError(null)
    try {
      const inst: Instrument = await call('symbols.resolve', { input: symbol })
      haptic.success()
      if (mode === 'add' && list) await addSymbol(list, inst)
      selectSymbol(inst)
      onClose()
    } catch (e) {
      haptic.error()
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <UI.Sheet.Root open={open} onOpenChange={(o) => !o && onClose()} snapPoints={[0.92]}>
      <UI.Sheet.Viewport>
        <UI.Sheet.Popup>
          <div className={dark ? 'td sheetBody' : 'td td-light sheetBody'} style={{ height: 'min(760px, 92vh)' }}>
            <div className="paneHead">
              <UI.Sheet.Close style={{ background: 'none', border: 0, padding: 0 }}>
                <span className="iconBtn" style={{ color: 'var(--accent)' }}>DONE</span>
              </UI.Sheet.Close>
              <UI.Sheet.Title>
                <span className="lbl">{mode === 'add' ? `Add to ${list ?? 'watchlist'}` : 'Symbol'}</span>
              </UI.Sheet.Title>
            </div>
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
              {error ? <span className="down" style={{ fontSize: pt(12) }}>{error}</span> : null}
            </div>
            <div className="col scroll" style={{ flex: 1 }}>
              {query.trim() && !results.some((r) => r.symbol.toUpperCase() === query.trim().toUpperCase()) ? (
                <ResultRow symbol={query.trim().toUpperCase()} description="Look up exactly this" onPick={pick} busy={busy} />
              ) : null}
              {results.map((r) => (
                <ResultRow key={r.symbol} symbol={r.symbol} description={r.description} onPick={pick} busy={busy} />
              ))}
            </div>
          </div>
        </UI.Sheet.Popup>
      </UI.Sheet.Viewport>
    </UI.Sheet.Root>
  )
}

function ResultRow({ symbol, description, onPick, busy }: { symbol: string; description: string; onPick: (s: string) => void; busy: boolean }) {
  return (
    <button
      type="button"
      className="tr"
      style={{ minHeight: 48, border: 0, borderBottom: '1px solid var(--line)', width: '100%', gap: 12 }}
      disabled={busy}
      data-testid={`search-result-${symbol}`}
      onClick={() => onPick(symbol)}
    >
      <span className="sym" style={{ width: 90 }}>
        {symbol}
      </span>
      <span className="muted" style={{ flex: 1, textAlign: 'left', fontSize: pt(12), overflow: 'hidden', whiteSpace: 'nowrap' }}>
        {description}
      </span>
    </button>
  )
}

import { plainWords } from '@tasty-desk/core/orderWords'
import { classifyInput, nameOfSymbol, occToStreamer } from '@tasty-desk/core/symbols'
import type { Instrument } from '@tasty-desk/core/types'
import { iOS } from 'one/ios'
import * as UI from 'one/ui'
import { useEffect, useRef, useState } from 'react'
import { call, conn } from '../lib/conn'
import { watchlists } from '../lib/data'
import { dayChange, dayChangePct, dir, pct, px } from '../lib/format'
import { haptic } from '../lib/haptics'
import { useKeyboardHeight } from '../lib/keyboard'
import { addSymbol, listsLocked } from '../lib/lists'
import { useFresh, useQuote } from '../lib/quotes'
import { recentSymbols } from '../lib/recentSymbols'
import { found } from '../lib/search'
import { selectSymbol, ui } from '../lib/state'
import { useStore } from '../lib/store'
import { useQuoteSubs } from '../lib/subs'
import { useTextScale } from '../lib/textScale'
import { SymbolField } from './SymbolField'
import { SheetBody } from './SheetBody'
import { useDark } from './theme'

export interface Match {
  symbol: string
  description?: string
  streamerSymbol?: string
}

interface ResultsProps {
  query: string
  onSelect: (inst: Instrument) => void
  addTo?: string
  /** Only the Search tab offers Add alongside each result. */
  showAdd?: boolean
  submit?: number
}

// The search endpoint returns names, not quote keys. A futures product
// needs the server to pick the front contract before we can display a price.
async function suggest(query: string): Promise<Match[]> {
  const kind = classifyInput(query).kind
  if (kind !== 'equity' && kind !== 'future-product') return [await call('symbols.resolve', { input: query })]
  const found = (await call('symbols.search', { query })).slice(0, 25)
  if (kind === 'future-product' && !found.length && query.length > 1) return [await call('symbols.resolve', { input: query })]
  const rows = await Promise.all(found.map(async (hit): Promise<Match> => {
    if (hit.symbol.startsWith('/')) {
      try {
        return await call('symbols.resolve', { input: hit.symbol })
      } catch {
        return hit
      }
    }
    return { ...hit, streamerSymbol: occToStreamer(hit.symbol) ?? hit.symbol }
  }))
  return [...new Map(rows.map(row => [row.symbol, row])).values()]
}

export function SearchResults({ query, onSelect, addTo, showAdd = false, submit = 0 }: ResultsProps) {
  const q = query.trim().toUpperCase()
  const c = useStore(conn)
  const online = c.state === 'ready'
  const lists = useStore(watchlists)
  const current = useStore(ui, s => s.watchlist)
  const list = lists.lists.find(l => l.name === current) ?? lists.lists[0]
  // as they stood when this opened: the one just picked goes to the top, from under the finger
  const recents = useStore(recentSymbols)
  const [opened] = useState(recents)
  const recent = opened.length ? opened : recents
  const [results, setResults] = useState<Match[] | null>(() => (found.last?.q === q ? found.last.rows : null))
  const back = useRef(!!results)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [spinner, setSpinner] = useState(false)
  const lastSubmit = useRef(submit)
  const seq = useRef(0)
  const rows = !online ? [] : q ? results ?? [] : recent
  const scale = useTextScale()
  // the sheet makes this room itself (SheetBody)
  const keys = useKeyboardHeight()
  useQuoteSubs(rows.map(r => r.streamerSymbol))

  useEffect(() => {
    const kept = back.current
    back.current = false
    if (!kept) setResults(null)
    setBusy(false)
    setError('')
    let active = true
    const t = setTimeout(async () => {
      if (!q || !online || kept) return
      try {
        const matches = await suggest(q)
        if (!active) return
        if (matches.length) found.last = { q, rows: matches }
        setResults(matches)
      } catch (e) {
        if (active) setError((e as Error).message)
      }
    }, 140)
    return () => {
      active = false
      seq.current++
      clearTimeout(t)
    }
  }, [q, online])

  const loading = online && !error && (busy || (!!q && !results))
  useEffect(() => {
    setSpinner(false)
    if (!loading) return
    const t = setTimeout(() => setSpinner(true), 300)
    return () => clearTimeout(t)
  }, [loading, q])

  async function pick(symbol: string, add = false) {
    if (!online || busy) return
    const n = ++seq.current
    setBusy(true)
    setError('')
    try {
      const inst = await call('symbols.resolve', { input: symbol })
      if (n !== seq.current) return
      if (add || addTo) await addSymbol(addTo ?? list?.name ?? 'Main', inst)
      if (n !== seq.current) return
      if (!add) onSelect(inst)
      haptic.success()
    } catch (e) {
      if (n !== seq.current) return
      setError((e as Error).message)
      haptic.error()
    } finally {
      if (n === seq.current) setBusy(false)
    }
  }
  useEffect(() => {
    if (submit === lastSubmit.current) return
    lastSubmit.current = submit
    if (q) void pick(q)
  }, [submit])

  const message = !online ? 'Search needs the server' : error ? plainWords(error) : results?.length === 0 && q ? `Nothing for ${q}` : ''
  const status = message ? <span className={error ? 'down' : 'muted'} style={{ padding: 18 }}>{message}</span>
    : loading && spinner ? <UI.Spinner size="regular" aria-label="Searching" /> : null
  const height = Math.round(53 * scale)
  const hits = rows.map(r => (
    <ResultRow
      key={r.symbol}
      item={r}
      busy={busy}
      height={height}
      onPick={() => void pick(r.symbol)}
      add={showAdd ? {
        list: list?.name ?? 'Main',
        added: !!list?.items.some(it => it.symbol === r.symbol),
        locked: !!listsLocked(c, lists.rev),
        onAdd: () => void pick(r.symbol, true)
      } : undefined}
    />
  ))
  return (
    <div className="col grow" data-testid="search-page">
      {rows.length ? null : status}
      {/* No iOS.List: a row of ours in one takes no touch from when the keyboard comes up until something in the row changes. */}
      <div className="col grow scroll" style={showAdd ? { '--end': `${keys}px` } : undefined}>
        {hits}
        <div className="sheetEnd" />
      </div>
      {/* beneath rows that are there already: above them it would move them */}
      {rows.length && status ? <div className="col" style={{ paddingBottom: showAdd ? keys : 0 }}>{status}</div> : null}
    </div>
  )
}

function ResultRow({ item, height, busy, onPick, add }: {
  item: Match
  height: number
  busy: boolean
  onPick: () => void
  add?: { list: string; added: boolean; locked: boolean; onAdd: () => void }
}) {
  const q = useQuote(item.streamerSymbol)
  const fresh = useFresh(item.streamerSymbol)
  const name = nameOfSymbol(item.symbol)
  const dark = useDark()
  return (
    <div className="row searchRow" style={{ height }}>
      <button type="button" className="row searchHit" disabled={busy} onClick={onPick} data-testid={`search-result-${item.symbol}`}>
        <div className="col grow" style={{ textAlign: 'left' }}>
          <span className="searchName">{name}</span>
          {item.description ? <span className="muted">{item.description}</span> : null}
        </div>
        <div className="col" style={{ textAlign: 'right' }}>
          <span className={fresh ? 'searchPrice' : 'searchPrice muted'}>{px(q?.last)}</span>
          <span className={fresh ? dir(dayChange(q)) : 'muted'}>{pct(dayChangePct(q))}</span>
        </div>
      </button>
      {add ? (
        <button type="button" className="iconBtn" aria-label={add.added ? `${name} in ${add.list}` : `Add ${name} to ${add.list}`}
          data-testid={`search-${add.added ? 'added' : 'add'}-${item.symbol}`} disabled={!add.added && (busy || add.locked)} onClick={add.added ? undefined : add.onAdd} aria-pressed={add.added}>
          <iOS.Image systemName={add.added ? 'checkmark' : 'plus'} swiftStyle={{
            width: 20, height: 20, fontSize: 17,
            foregroundStyle: add.added ? dark ? '#e8a93a' : '#8f5e07' : dark ? '#f2f2f2' : '#111111'
          }} />
        </button>
      ) : null}
    </div>
  )
}

export function SymbolSearch({ open, onClose, list }: {
  open: boolean
  onClose: () => void
  list: string
}) {
  const [query, setQuery] = useState('')
  const [submit, setSubmit] = useState(0)
  useEffect(() => {
    if (!open) {
      setQuery('')
      setSubmit(0)
    }
  }, [open])
  if (!open) return null
  return (
    <UI.Sheet.Root open snapPoints={[1]} onOpenChange={v => !v && onClose()}>
      <UI.Sheet.Viewport>
        <UI.Sheet.Popup>
          <SheetBody tall testID="watch-search" style={{ flex: 1, minHeight: 0 }}>
            <div className="col grow" style={{ padding: '0 var(--right, 0px) 0 var(--left, 0px)' }}>
              <div className="row" style={{ padding: '16px 18px 0' }}>
                <span className="section-head grow">Add to {list}</span>
                <button type="button" className="iconBtn" onClick={onClose}>Cancel</button>
              </div>
              <SymbolField autoFocus onChange={setQuery} onSubmit={text => {
                setQuery(text)
                setSubmit(n => n + 1)
              }} />
              <SearchResults submit={submit} query={query} addTo={list} onSelect={inst => {
                selectSymbol(inst)
                onClose()
              }} />
            </div>
          </SheetBody>
        </UI.Sheet.Popup>
      </UI.Sheet.Viewport>
    </UI.Sheet.Root>
  )
}

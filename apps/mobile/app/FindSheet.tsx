// Find, from the bar: the lists' own rows to pick from, under the system's
// search field for any other symbol. It only selects; adding is in Lists and Search.
import type { WatchItem } from '@tasty-desk/core/types'
import { nameOfSymbol } from '@tasty-desk/core/symbols'
import * as UI from 'one/ui'
import { useMemo, useState } from 'react'
import { instrumentOf, watchlists } from '../lib/data'
import { dayChange, dayChangePct, dir, pct, px } from '../lib/format'
import { useFresh, useQuote } from '../lib/quotes'
import { selectSymbol, ui } from '../lib/state'
import { useStore } from '../lib/store'
import { useQuoteSubs } from '../lib/subs'
import { useTextScale } from '../lib/textScale'
import { SheetBody } from './SheetBody'
import { SymbolField } from './SymbolField'
import { SearchResults } from './SymbolSearch'
import { ListNames } from './Watchlist'

/** The chart behind stays in view; pulled up, there is room for the keyboard too. */
const HEIGHT = 430

export function FindSheet({ open, onClose }: { open: boolean; onClose: () => void }) {
  return (
    <UI.Sheet.Root open={open} snapPoints={[HEIGHT, 1]} defaultSnapPoint={HEIGHT} onOpenChange={(o) => !o && onClose()}>
      <UI.Sheet.Viewport>
        <UI.Sheet.Popup>
          <SheetBody tall open={open} testID="find" style={{ flex: 1, minHeight: 0, backgroundColor: 'transparent' }}>
            {open ? <Find onClose={onClose} /> : null}
          </SheetBody>
        </UI.Sheet.Popup>
      </UI.Sheet.Viewport>
    </UI.Sheet.Root>
  )
}

function Find({ onClose }: { onClose: () => void }) {
  const { lists } = useStore(watchlists)
  const current = useStore(ui, (s) => s.watchlist)
  const [name, setName] = useState(current)
  const [query, setQuery] = useState('')
  /** goes up with every Search on the keyboard */
  const [submit, setSubmit] = useState(0)
  const list = lists.find((l) => l.name === name) ?? lists[0]
  const pick = (item: WatchItem) => {
    // the bar's swipe goes on in the list it was picked from
    ui.set((s) => ({ ...s, watchlist: list!.name }))
    selectSymbol(instrumentOf(item))
    onClose()
  }
  return (
    <div className="col grow" style={{ padding: '12px var(--right, 0px) 0 var(--left, 0px)' }}>
      <SymbolField
        onChange={setQuery}
        onSubmit={(text) => {
          setQuery(text)
          setSubmit((n) => n + 1)
        }}
      />
      {query.trim() ? (
        <SearchResults
          query={query}
          submit={submit}
          onSelect={(inst) => {
            selectSymbol(inst)
            onClose()
          }}
        />
      ) : (
        <>
          {lists.length > 1 ? (
            <div className="row" style={{ flex: 'none', height: 44, padding: '0 14px' }}>
              <ListNames names={lists.map((l) => l.name)} open={list?.name} onOpen={setName} />
            </div>
          ) : null}
          {list?.items.length ? <Rows key={list.name} items={list.items} onPick={pick} /> : <span className="muted" style={{ padding: 18 }}>No symbols in this list</span>}
        </>
      )}
    </div>
  )
}

/** Drawn here: the native list of Lists has no height inside a sheet. */
function Rows({ items, onPick }: { items: WatchItem[]; onPick: (item: WatchItem) => void }) {
  useQuoteSubs(useMemo(() => items.map((i) => i.streamerSymbol), [items]))
  const height = Math.round(52 * useTextScale())
  return (
    <div className="col scroll grow">
      {items.map((i) => (
        <Row key={i.symbol} item={i} height={height} onPick={() => onPick(i)} />
      ))}
      <div className="sheetEnd" />
    </div>
  )
}

function Row({ item, height, onPick }: { item: WatchItem; height: number; onPick: () => void }) {
  const q = useQuote(item.streamerSymbol)
  const fresh = useFresh(item.streamerSymbol)
  const here = useStore(ui, (s) => s.symbol.symbol === item.symbol)
  return (
    <button type="button" className="row findRow" style={{ height }} aria-current={here || undefined} onClick={onPick} data-testid={`find-${item.symbol}`}>
      <span className={here ? 'findName accent' : 'findName'}>{nameOfSymbol(item.symbol)}</span>
      <span className="col" style={{ alignItems: 'flex-end' }}>
        <span className={fresh ? 'findPrice' : 'findPrice stale'}>{px(q?.last)}</span>
        <span className={fresh ? dir(dayChange(q)) : 'stale'}>{pct(dayChangePct(q))}</span>
      </span>
    </button>
  )
}

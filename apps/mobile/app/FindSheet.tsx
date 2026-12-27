// Find, from the bar: the lists' own rows to pick from, under the system's
// search field for any other symbol. It only selects; adding is in Lists and Search.
import type { WatchItem } from '@tasty-desk/core/types'
import * as UI from 'one/ui'
import { useState } from 'react'
import { instrumentOf, watchlists } from '../lib/data'
import { selectSymbol, ui } from '../lib/state'
import { useStore } from '../lib/store'
import { SheetBody } from './SheetBody'
import { SymbolField } from './SymbolField'
import { SearchResults } from './SymbolSearch'
import { ListNames, WatchRows } from './Watchlist'

/** The chart behind stays in view; pulled up, there is room for the keyboard too. */
const HEIGHT = 430

export function FindSheet({ open, onClose }: { open: boolean; onClose: () => void }) {
  return (
    <UI.Sheet.Root open={open} snapPoints={[HEIGHT, 1]} defaultSnapPoint={HEIGHT} onOpenChange={(o) => !o && onClose()}>
      <UI.Sheet.Viewport>
        <UI.Sheet.Popup>
          <SheetBody tall open={open} testID="find" style={{ flex: 1, minHeight: 0 }}>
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
    <div className="col grow" style={{ paddingTop: 12 }}>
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
          {list?.items.length ? <WatchRows key={list.name} items={list.items} onSelect={pick} /> : <span className="muted" style={{ padding: 18 }}>No symbols in this list</span>}
        </>
      )}
    </div>
  )
}

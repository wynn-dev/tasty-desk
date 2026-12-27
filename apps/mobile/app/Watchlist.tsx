import { nameOfSymbol } from '@tasty-desk/core/symbols'
import type { WatchItem } from '@tasty-desk/core/types'
import { Stack } from 'one'
import * as UI from 'one/ui'
import { useEffect, useMemo, useRef, useState } from 'react'
import { conn } from '../lib/conn'
import { instrumentOf, watchlists } from '../lib/data'
import { followEdits } from '../lib/editMode'
import { dayChange, dayChangePct, pct, px, signed } from '../lib/format'
import { EDIT, editNames, watchName } from '../lib/gridFit'
import { haptic } from '../lib/haptics'
import { listsLocked, moveSymbol, removeSymbol } from '../lib/lists'
import type { Tab } from '../lib/nav'
import { readJson, writeJson } from '../lib/persist'
import { useQuoteBook } from '../lib/quotes'
import { ensureSparks, sparklines } from '../lib/sparks'
import { selectSymbol, ui } from '../lib/state'
import { useStore } from '../lib/store'
import { useQuoteSubs } from '../lib/subs'
import { noCanvas } from '../lib/testing'
import { useTextScale } from '../lib/textScale'
import type { ScrollHandle } from './grid/openAt'
import { ListSheet, ListTitle, listMenu, type ListSheetOf } from './ManageLists'
import { useTitle } from './header'
import { usePaneInsets, useRail } from './Page'
import { TallSheet } from './SheetBody'
import { useSize } from './size'
import { SymbolSearch } from './SymbolSearch'
import { useDark } from './theme'
import { WatchEditor } from './WatchEditor'

export function Watchlist({ dense, openTab, testID = 'watchlist' }: { dense?: boolean; openTab?: Tab; testID?: string }) {
  const lists = useStore(watchlists)
  const current = useStore(ui, (s) => s.watchlist)
  const list = lists.lists.find((l) => l.name === current) ?? lists.lists[0]
  const [edit, setEdit] = useState(false)
  const [search, setSearch] = useState(false)
  const [sheet, setSheet] = useState<ListSheetOf | null>(null)
  const c = useStore(conn)
  const locked = listsLocked(c, lists.rev)
  const [failed, setFailed] = useState<string | null>(null)
  // iOS can keep a drop refused before its animation finished. Recreate
  // the list then, never on a price tick.
  const [refused, setRefused] = useState(0)
  const [run] = useState(() => followEdits(
    (why) => {
      haptic.error()
      setFailed(why)
      setRefused((n) => n + 1)
    },
    () => setFailed(null)
  ))
  const box = useRef<HTMLDivElement | null>(null)
  const { top, right, bottom, left } = usePaneInsets()
  const { w } = useSize(box)
  const text = useTextScale()
  const editing = edit && !locked && !!list?.items.length
  useEffect(() => {
    if (!editing) setEdit(false)
  }, [editing])
  // A pair of contracts must always be distinguishable between the handles.
  const inSheet = editing && !!w && !editNames(list.items.map(i => i.symbol), EDIT.room(w - left - right, text) / text).fits
  const stop = () => setEdit(false)
  const title = useTitle(list?.name ?? 'Lists')
  const rail = useRail()
  const menu = listMenu(lists.lists, list, !!locked, setSheet, stop)
  const add = () => setSearch(true)
  const notice = failed ?? (c.state === 'ready' && lists.rev >= 0 ? locked : null)
  const warning = notice ? (
    <div className="banner" data-testid="watch-notice">
      <span className="down grow">{notice}</span>
      {failed ? <button type="button" className="iconBtn" onClick={() => setFailed(null)}>Dismiss</button> : null}
    </div>
  ) : null
  const rows = list?.items.length ? (
    <WatchRows
      key={JSON.stringify([list.name, refused])}
      items={list.items}
      listName={list.name}
      bottom={inSheet ? 0 : bottom}
      editing={editing}
      onSelect={(item) => {
        haptic.select()
        selectSymbol(instrumentOf(item), openTab)
      }}
      onRemove={locked ? undefined : (symbol) => {
        haptic.tap('medium')
        run(removeSymbol(list.name, symbol))
      }}
      onReorder={(symbol, anchor, after) => {
        haptic.select()
        run(moveSymbol(list.name, symbol, anchor, after))
      }}
    />
  ) : (
    <div className="col grow" style={{ justifyContent: 'center', alignItems: 'center', gap: 12, paddingBottom: bottom }}>
      <span className="section-head">No symbols yet</span>
      <button type="button" className="btn btnPrimary" disabled={!!locked} onClick={add}>Add</button>
    </div>
  )
  return (
    <div ref={box} className="panel grow" data-testid={testID} style={{ paddingTop: top, paddingLeft: left, paddingRight: right, boxSizing: 'border-box' }}>
      {dense ? null : (
        <Stack.Screen options={{
          ...title,
          unstable_headerLeftItems: () => rail ? [] : [menu.button],
          unstable_headerRightItems: () => editing
            ? [{ type: 'button', label: 'Done', identifier: 'watch-done', onClick: stop }]
            : [
                { type: 'button', label: 'Add symbol', identifier: 'watch-add', disabled: !!locked, icon: { type: 'sfSymbol', name: 'plus' }, onClick: add },
                { type: 'button', label: 'Edit watchlist', identifier: 'watch-edit', disabled: !!locked || !list?.items.length, icon: { type: 'sfSymbol', name: 'arrow.up.arrow.down' }, onClick: () => setEdit(true) }
              ]
        }} />
      )}
      {rail && !dense ? <ListTitle menu={menu} /> : null}
      {inSheet ? (
        <TallSheet open title={`Edit ${list.name}`} share={0.95} onClose={stop} top={warning} testID="watch-edit-sheet" closeID="watch-edit-done">
          {rows}
        </TallSheet>
      ) : <>{warning}{rows}</>}
      <ListSheet sheet={sheet} lists={lists.lists} onClose={() => setSheet(null)} />
      <SymbolSearch open={search} onClose={() => setSearch(false)} list={list?.name ?? 'Main'} />
    </div>
  )
}

interface RowProps {
  items: WatchItem[]
  listName?: string
  bottom?: number
  onSelect: (item: WatchItem) => void
  editing?: boolean
  onRemove?: (symbol: string) => void
  onReorder?: (symbol: string, anchor: string, after: boolean) => void
}

/** Shared by Lists and the pane beside the chart. */
export function WatchRows({ items, listName, bottom = 0, onSelect, editing = false, onRemove, onReorder }: RowProps) {
  const [bookmark] = useState(() => listName ? readJson<{ listName: string; first: string }>('td.listTop') : undefined)
  const selected = useStore(ui, s => s.symbol.symbol)
  const online = useStore(conn, c => c.state === 'ready')
  const bySymbol = useMemo(() => new Map(items.map(item => [item.symbol, item])), [items])
  const streamers = useMemo(() => items.map(item => item.streamerSymbol), [items])
  useQuoteSubs(streamers)
  const first = bookmark && bookmark.listName === listName ? bookmark.first : ''
  const top = useRef(first)
  const history = useStore(sparklines)
  const still = useStore(noCanvas)
  useEffect(() => {
    if (still) return
    const load = () => ensureSparks(streamers, items.findIndex(item => item.symbol === top.current))
    load()
    const t = setInterval(load, 10_000)
    return () => clearInterval(t)
  }, [streamers, online, items, still])
  // One patches native props independently. Keep the 92 historical samples
  // per symbol off the bridge while the live prices change.
  // In the simulator suite, canvas=0 suppresses the sparkline and price
  // flash so the runner can settle. The live text and native list remain.
  const histories = useMemo(() => streamers.map(s => (still ? undefined : history.get(s)) ?? { start: 0, line: [], gaps: [] }), [streamers, history, still])
  const names = useMemo(() => items.map(({ symbol }) => {
    const { name, sub } = watchName(symbol)
    return { symbol, label: nameOfSymbol(symbol), name, detail: sub ?? '' }
  }), [items])
  const book = useQuoteBook()
  const rows = useMemo(() => streamers.map((key, index) => {
    const q = book.quote(key)
    const name = names[index]!
    return {
      ...name,
      spread: name.detail ? '' : `${px(q?.bid)} × ${px(q?.ask)}`,
      last: still ? null : q?.last ?? null, base: q?.prevClose ?? null,
      price: px(q?.last), points: signed(dayChange(q)), percent: pct(dayChangePct(q)),
      fresh: online && book.fresh(key), loading: online && !q
    }
  }), [names, streamers, online, book, still])
  return (
    <WatchEditor
      style={{ flex: 1 }}
      rows={rows}
      histories={histories}
      bottom={bottom}
      selected={selected}
      dark={useDark()}
      scale={useTextScale()}
      editing={editing}
      writable={!!onRemove}
      onStep={haptic.select}
      first={first}
      onScroll={first => {
        top.current = first
        if (!still) ensureSparks(streamers, items.findIndex(item => item.symbol === first))
        if (listName) writeJson('td.listTop', { listName, first })
      }}
      onSelect={symbol => {
        const item = bySymbol.get(symbol)
        if (item) onSelect(item)
      }}
      onReorder={(symbol, anchor, after) => onReorder?.(symbol, anchor, after)}
      onRemove={symbol => onRemove?.(symbol)}
    />
  )
}

/** The lists' names. The open one is scrolled into view, also when it was only just made. */
export function ListNames({ names, open, onOpen }: { names: string[]; open?: string; onOpen: (name: string) => void }) {
  const host = useRef<HTMLDivElement | null>(null)
  const scroller = useRef<ScrollHandle | null>(null)
  const row = useRef<HTMLDivElement | null>(null)
  const on = useRef<HTMLButtonElement | null>(null)
  const { w } = useSize(host)
  const at = open === undefined ? -1 : names.indexOf(open)
  useEffect(() => {
    if (at < 0 || !w) return
    // after the names are laid out: a scroll view clamps to the content it has
    const r = requestAnimationFrame(() => {
      if (!row.current || !on.current) return
      const all = row.current.getBoundingClientRect()
      const name = on.current.getBoundingClientRect()
      const x = name.left - all.left - (w - name.width) / 2
      scroller.current?.scrollTo({ x: Math.max(0, Math.min(x, all.width - w)), y: 0, animated: false })
    })
    return () => cancelAnimationFrame(r)
  }, [open, at, w])
  return (
    <div ref={host} style={{ flex: 1, minWidth: 0 }}>
      <UI.Scroll axis="x" ref={scroller as never}>
        <div ref={row} className="row" style={{ gap: 6, width: 'max-content' }}>
          {names.map((name) => (
            <button key={name} ref={name === open ? on : undefined} type="button" className={name === open ? 'chip chipOn' : 'chip'} onClick={() => onOpen(name)}>
              {name}
            </button>
          ))}
        </div>
      </UI.Scroll>
    </div>
  )
}


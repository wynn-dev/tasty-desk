// Watchlists: synced with the server, live rows with flashes and sparklines.
// Two renderers (see docs/PERFORMANCE.md): native text rows, or one Skia
// canvas for the whole table.
import type { WatchItem } from '@tasty-desk/core/types'
import * as UI from 'one/ui'
import { useValue } from 'one/values'
import { memo, useCallback, useEffect, useMemo, useReducer, useRef, useState, type ReactNode } from 'react'
import { instrumentOf, watchlists } from '../lib/data'
import { dayChange, dayChangePct, dir, pct, px, signed } from '../lib/format'
import { haptic } from '../lib/haptics'
import { listsLocked, moveSymbol, removeSymbol } from '../lib/lists'
import { optionTerms } from '../lib/options'
import { getMoves, getQuote, isFresh, quoteTick, useFresh, useQuote, useQuoteBook, freshTick } from '../lib/quotes'
import { selectSymbol, ui, type CompactTab } from '../lib/state'
import { sheetWidth } from '../lib/layout'
import { useStore } from '../lib/store'
import { useQuoteSubs } from '../lib/subs'
import { ensureSparks, sparkShown, sparkTick, sparkline } from '../lib/sparks'
import { clientRef, conn } from '../lib/conn'
import { FixedList } from './FixedList'
import { CanvasGrid, type GridColumn, type SkContext } from './grid/CanvasGrid'
import type { ScrollHandle } from './grid/openAt'
import type { GridPalette } from './grid/textCache'
import { useDark, usePalette, useGridMode } from './theme'
import { ListSheet, ManageLists, type ListSheetOf } from './ManageLists'
import { TallSheet } from './SheetBody'
import { windowShape } from './reserve'
import { useSize } from './size'
import { WatchEditor } from './WatchEditor'
import { SymbolSearch } from './SymbolSearch'
import { TEST_HOOKS } from '../lib/hooks'
import { noCanvas } from '../lib/testing'
import { editNext, editView, followEdits } from '../lib/editMode'
import { EDIT, editNames, editText, nameSize, WATCH, watchFit, watchName, type WatchFit } from '../lib/gridFit'
import { barText, pt, useTextScale } from '../lib/textScale'

const FLASH_MS = 350

export function Watchlist({ dense, openTab, onOpen, testID = 'watchlist' }: { dense?: boolean; openTab?: CompactTab; onOpen?: () => void; testID?: string }) {
  const lists = useStore(watchlists)
  const current = useStore(ui, (s) => s.watchlist)
  const selected = useStore(ui, (s) => s.symbol.symbol)
  const list = lists.lists.find((l) => l.name === current) ?? lists.lists[0]
  const items = list?.items ?? []
  const [mode, act] = useReducer(editNext, 'off')
  const [search, setSearch] = useState(false)
  const [sheet, setSheet] = useState<ListSheetOf | null>(null)
  const grid = useGridMode()
  const client = useStore(clientRef)
  const locked = listsLocked(useStore(conn), lists.rev)
  const lockedFor = useSettled(locked)
  // why an edit did not stick: until it is dismissed or a later edit is saved
  const [failed, setFailed] = useState<string | null>(null)
  // iOS's list keeps a drop that was refused before it had settled, and removes by position: it starts afresh
  const [refused, setRefused] = useState(0)
  const [run] = useState(() =>
    followEdits(
      (why) => {
        haptic.error()
        setFailed(why)
        setRefused((n) => n + 1)
      },
      () => setFailed(null)
    )
  )
  const remove = useCallback(
    (symbol: string) => {
      haptic.tap('medium')
      if (list) run(removeSymbol(list.name, symbol))
    },
    [list?.name, run]
  )
  useEffect(() => {
    if (locked) act('locked')
  }, [locked])
  const streamers = useMemo(() => items.map((i) => i.streamerSymbol), [items])
  useQuoteSubs(streamers)
  const select = useCallback(
    (it: WatchItem) => {
      haptic.select()
      selectSymbol(instrumentOf(it), openTab)
      onOpen?.()
    },
    [openTab, onOpen]
  )

  const box = useRef<HTMLDivElement | null>(null)
  const { w } = useSize(box)
  const text = useTextScale()
  const fit = useMemo(() => watchFit(w, text, !!dense), [w, text, dense])
  const rowH = fit.row * fit.zoom
  useEffect(() => {
    const load = () => ensureSparks(fit.spark ? streamers : [])
    load()
    const t = setInterval(load, 60_000)
    return () => clearInterval(t)
  }, [streamers, client?.state, fit.spark])
  const shape = useStore(windowShape)
  const edit = useMemo(() => editNames(items.map((i) => i.symbol), EDIT.room(w, text)), [items, w, text])
  // too narrow to tell two contracts apart: the rows are edited in a sheet, never over another
  const view = editView(mode, items.length, !w || edit.fits, !!sheet || search)
  const inPane = view.editor === 'pane'
  const inSheet = view.editor === 'sheet'
  const editor = view.editor && list ? <Editor key={`${refused} ${list.name}`} list={list.name} items={items} names={edit.names} scale={editText(edit.names, EDIT.room(inSheet && shape ? sheetWidth(shape) : w, text), text)} selected={selected} run={run} onRemove={remove} /> : null
  // drawn once, where the editor is
  const notice = failed ?? lockedFor ? (
    <div className="banner" data-testid="watch-notice">
      <span className={failed ? 'down grow' : 'grow'}>{failed ?? lockedFor}</span>
      {failed ? (
        <button type="button" className="iconBtn" aria-label="Dismiss" onClick={() => setFailed(null)}>
          ✕
        </button>
      ) : null}
    </div>
  ) : null
  return (
    <div ref={box} className="panel grow" data-testid={testID}>
      <div className="paneHead">
        <ListNames
          names={lists.lists.map((l) => l.name)}
          open={list?.name}
          onOpen={(name) => {
            if (name !== list?.name) act('list')
            ui.set((s) => ({ ...s, watchlist: name }))
          }}
        />
        <button type="button" className="iconBtn" disabled={!!locked} aria-label={view.head === 'done' ? 'Done' : 'Edit watchlist'} data-testid="watch-edit" onClick={() => act(view.head)}>
          {view.head === 'done' ? 'DONE' : 'EDIT'}
        </button>
        <button type="button" className="iconBtn" disabled={!!locked} aria-label="Add symbol" data-testid="watch-add" onClick={() => setSearch(true)} style={{ fontSize: pt(20) }}>
          +
        </button>
      </div>
      {view.lists ? <ManageLists current={list} onOpen={setSheet} onRows={view.again ? () => act('edit') : undefined} /> : null}
      {inSheet ? null : notice}
      <div className="thead" style={{ padding: `0 ${6 * fit.zoom}px`, '--fs': String(Math.min(barText(text), fit.zoom)) }}>
        <span className="th" style={{ flex: 1, textAlign: 'left' }}>
          {inPane ? 'Drag to reorder' : 'Symbol'} {lists.rev < 0 ? '· cached' : ''}
        </span>
        {!inPane ? (
          <>
            <span className="th" style={{ width: WATCH.last * fit.zoom }}>Last</span>
            {fit.pct ? <span className="th" style={{ width: WATCH.pct * fit.zoom }}>Chg %</span> : null}
          </>
        ) : null}
      </div>
      {!items.length ? (
        <div className="col" style={{ padding: 24, alignItems: 'center', gap: 10 }}>
          <span className="muted">{list ? 'This list is empty.' : 'There are no lists.'}</span>
          <button type="button" className="btn btnSm" disabled={!!locked} onClick={() => setSearch(true)}>
            Add a symbol
          </button>
        </div>
      ) : inPane ? (
        editor
      ) : grid === 'canvas' ? (
        <WatchCanvas
          items={items}
          fit={fit}
          selected={selected}
          onSelect={select}
          onEdit={
            locked
              ? undefined
              : () => {
                  // long-press edits the rows, like the system lists
                  if (mode !== 'rows') haptic.tap('medium')
                  act('edit')
                }
          }
          onRemove={locked || dense ? undefined : remove}
        />
      ) : (
        <div className="col" style={{ flex: 1, minHeight: 0, '--fs': String(fit.zoom) }}>
        <FixedList
          items={items}
          rowHeight={rowH}
          keyOf={(i) => i.symbol}
          render={(it) => (
            <WatchRow item={it} fit={fit} dense={!!dense} selected={it.symbol === selected} onSelect={select} onRemove={locked || dense ? undefined : remove} />
          )}
        />
        </div>
      )}
      <TallSheet open={inSheet} title={`Edit ${list?.name ?? ''}`} share={0.95} onClose={() => inSheet && act('sheetDone')} top={notice} testID="watch-edit-sheet" closeID="watch-edit-done">
        {inSheet ? editor : null}
      </TallSheet>
      <ListSheet sheet={sheet} lists={lists.lists} onClose={() => setSheet(null)} />
      <SymbolSearch open={search} onClose={() => setSearch(false)} list={list?.name ?? 'Main'} />
    </div>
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
              {name.toUpperCase()}
            </button>
          ))}
        </div>
      </UI.Scroll>
    </div>
  )
}

/** The reason once it has held for a moment: connecting at launch is not worth a banner. */
function useSettled(why: string | null): string | null {
  const [settled, setSettled] = useState<string | null>(null)
  useEffect(() => {
    if (!why) return setSettled(null)
    const t = setTimeout(() => setSettled(why), 1500)
    return () => clearTimeout(t)
  }, [why])
  return settled
}

function Editor({
  list,
  items,
  names,
  scale,
  selected,
  run,
  onRemove
}: {
  list: string
  items: WatchItem[]
  /** the native rows know a symbol by the name they show */
  names: string[]
  /** the rows' text size */
  scale: number
  selected: string
  run: (edit: Promise<void>) => void
  onRemove: (symbol: string) => void
}) {
  const dark = useDark()
  const book = useQuoteBook()
  // undefined once another device has removed it
  const symbolOf = (name: string) => items[names.indexOf(name)]?.symbol
  const rows = items.map(({ symbol, streamerSymbol }, i) => {
    if (optionTerms(symbol)) return { symbol: names[i], price: '', change: '', fresh: true }
    const quote = book.quote(streamerSymbol)
    return { symbol: names[i], price: px(quote?.last), change: pct(dayChangePct(quote)), fresh: book.fresh(streamerSymbol) }
  })
  return (
    <WatchEditor
      style={{ flex: 1 }}
      rows={rows}
      selected={names[items.findIndex((i) => i.symbol === selected)] ?? ''}
      dark={dark}
      scale={scale}
      onReorder={(name, anchor, after) => {
        const [symbol, to] = [symbolOf(name), symbolOf(anchor)]
        if (!symbol || !to) return
        haptic.select()
        run(moveSymbol(list, symbol, to, after))
      }}
      onRemove={(name) => {
        const symbol = symbolOf(name)
        if (symbol) onRemove(symbol)
      }}
    />
  )
}

// ------------------------------------------------------------------ text rows

function useFlash(value: number | undefined, base: string) {
  const ref = useRef<HTMLSpanElement | null>(null)
  const prev = useRef<number | undefined>(undefined)
  useEffect(() => {
    const p = prev.current
    prev.current = value
    const el = ref.current
    if (!el || p === undefined || value === undefined || value === p) return
    el.className = `${base} ${value > p ? 'flashUp' : 'flashDown'}`
    const t = setTimeout(() => {
      el.className = base
    }, FLASH_MS)
    return () => clearTimeout(t)
  }, [value, base])
  return ref
}

const WatchRow = memo(function WatchRow({
  item,
  fit,
  dense,
  selected,
  onSelect,
  onRemove
}: {
  item: WatchItem
  fit: WatchFit
  dense: boolean
  selected: boolean
  onSelect: (it: WatchItem) => void
  onRemove?: (symbol: string) => void
}) {
  const q = useQuote(item.streamerSymbol)
  const fresh = useFresh(item.streamerSymbol)
  const chg = dayChange(q)
  const cls = fresh ? dir(chg) : 'stale'
  const last = useFlash(q?.last, 'cell')
  const { zoom } = fit
  const { name, sub } = watchName(item.symbol)
  const rowH = fit.row * zoom
  const row = (
    <div className={selected ? 'tr trOn' : 'tr'} style={{ height: rowH, padding: `0 ${(WATCH.pad / 2) * zoom}px` }} onClick={() => onSelect(item)} data-testid={`watch-row-${item.symbol}`}>
      <div className="col" style={{ flex: 1, whiteSpace: 'nowrap' }}>
        <span className="sym" style={{ fontSize: `calc(${nameSize(name, fit.name, WATCH.name)}px * var(--fs))` }}>{name}</span>
        {sub ? (
          <span className="muted" style={{ fontSize: `calc(${nameSize(sub, fit.name, WATCH.sub)}px * var(--fs))` }}>{sub}</span>
        ) : !dense && q?.bid !== undefined ? (
          <span className="faint" style={{ fontSize: `calc(${nameSize(`${px(q.bid)} × ${px(q.ask)}`, fit.name, WATCH.sub)}px * var(--fs))` }}>
            {px(q.bid)} × {px(q.ask)}
          </span>
        ) : null}
      </div>
      {fit.spark ? <Spark zoom={zoom} sym={item.streamerSymbol} last={q?.last} prevClose={q?.prevClose} /> : null}
      <span ref={last} className="cell" style={{ width: WATCH.last * zoom, boxSizing: 'border-box', height: rowH - 10 }}>
        <span className={!fresh ? 'stale' : fit.pct ? 'strong' : `strong ${cls}`} data-testid={`watch-last-${item.symbol}`}>
          {px(q?.last)}
        </span>
      </span>
      {fit.pct ? (
        <span className={`c ${cls}`} style={{ width: WATCH.pct * zoom, fontWeight: 600 }}>
          {dense ? pct(dayChangePct(q)) : <PctOrChg q={q} />}
        </span>
      ) : null}
    </div>
  )
  // dense (desk) rows use EDIT for removal; swipe actions are for the phone layout
  return onRemove ? <SwipeToRemove symbol={item.symbol} onRemove={onRemove}>{row}</SwipeToRemove> : row
})

function SwipeToRemove({ symbol, onRemove, children }: { symbol: string; onRemove: (symbol: string) => void; children: ReactNode }) {
  return (
    <UI.Swipeable.Root>
      {children}
      <UI.Swipeable.Actions edge="trailing">
        <UI.Swipeable.Action destructive onAction={() => onRemove(symbol)}>
          Remove
        </UI.Swipeable.Action>
      </UI.Swipeable.Actions>
    </UI.Swipeable.Root>
  )
}

function PctOrChg({ q }: { q: ReturnType<typeof getQuote> }) {
  return (
    <span className="col" style={{ alignItems: 'flex-end' }}>
      <span>{pct(dayChangePct(q))}</span>
      <span style={{ fontSize: pt(10.5), opacity: 0.8 }}>{signed(dayChange(q))}</span>
    </span>
  )
}

function Spark({ zoom, sym, last, prevClose }: { zoom: number; sym: string; last?: number; prevClose?: number }) {
  const pal = usePalette()
  const still = useStore(noCanvas)
  const bump = useValue(0)
  useEffect(() => {
    bump.set(bump.get() + 1)
  }, [last, bump])
  const signals = useMemo(() => [sparkTick, bump], [bump])
  if (TEST_HOOKS && still) return <div style={{ width: WATCH.spark * zoom, height: 24 * zoom }} />
  return (
    <div style={{ width: WATCH.spark * zoom, height: 24 * zoom }}>
      <UI.Canvas width={WATCH.spark * zoom} height={24 * zoom} signals={signals} draw={(c) => drawSpark(c, sym, 2 * zoom, 2 * zoom, 60 * zoom, 20 * zoom, prevClose, pal)} />
    </div>
  )
}

let sparkPaint: ReturnType<typeof UI.Drawing.Paint> | null = null
function drawSpark(c: SkContext, sym: string, x: number, y: number, w: number, h: number, base: number | undefined, pal: GridPalette) {
  sparkShown(sym)
  const pts = sparkline(sym)
  if (!pts || pts.length < 2) return
  let lo = Math.min(...pts)
  let hi = Math.max(...pts)
  if (base !== undefined) {
    lo = Math.min(lo, base)
    hi = Math.max(hi, base)
  }
  const span = hi - lo || 1
  const D = UI.Drawing
  if (!sparkPaint) {
    sparkPaint = D.Paint()
    sparkPaint.setAntiAlias(true)
    sparkPaint.setStyle(1 as never)
    sparkPaint.setStrokeWidth(1.25)
  }
  const b = D.PathBuilder.Make()
  for (let i = 0; i < pts.length; i++) {
    const px = x + (w * i) / (pts.length - 1)
    const py = y + h - ((pts[i] - lo) / span) * h
    if (i === 0) b.moveTo(px, py)
    else b.lineTo(px, py)
  }
  const path = b.build()
  const up = base !== undefined ? pts[pts.length - 1] >= base : pts[pts.length - 1] >= pts[0]
  sparkPaint.setColor(D.Color(up ? pal.up : pal.down))
  c.drawPath(path, sparkPaint)
  path.dispose()
  b.dispose()
  if (base !== undefined) {
    const by = y + h - ((base - lo) / span) * h
    sparkPaint.setColor(D.Color(pal.faint))
    c.drawLine(x, by, x + w, by, sparkPaint)
  }
}

// ------------------------------------------------------------------ canvas grid

function WatchCanvas({
  items,
  fit,
  selected,
  onSelect,
  onEdit,
  onRemove
}: {
  items: WatchItem[]
  fit: WatchFit
  selected: string
  onSelect: (it: WatchItem) => void
  onEdit?: () => void
  onRemove?: (symbol: string) => void
}) {
  const pal = usePalette()
  const columns = useMemo<GridColumn[]>(
    () =>
      [
        { id: 'sym', width: WATCH.symbol, flex: true, align: 'left' },
        ...(fit.spark ? [{ id: 'spark', width: WATCH.spark, align: 'left' } as const] : []),
        { id: 'last', width: WATCH.last, align: 'right' },
        ...(fit.pct ? [{ id: 'pct', width: WATCH.pct, align: 'right' } as const] : [])
      ],
    [fit.spark, fit.pct]
  )
  const signals = useMemo(() => [quoteTick, sparkTick, freshTick], [])
  const now = () => performance.now()
  const cell = (r: number, c: number) => {
    const it = items[r]
    if (!it) return null
    const q = getQuote(it.streamerSymbol)
    const fresh = isFresh(it.streamerSymbol)
    const id = columns[c].id
    const ch = dayChange(q)
    const tone = !fresh ? pal.stale : !ch ? pal.muted : ch > 0 ? pal.up : pal.down
    if (id === 'sym') {
      const { name, sub } = watchName(it.symbol)
      return { text: name, color: pal.strong, bold: true, size: nameSize(name, fit.name, WATCH.name), sub: sub ? { text: sub, color: pal.muted, size: nameSize(sub, fit.name, WATCH.sub) } : undefined }
    }
    if (id === 'spark') return null
    if (id === 'last') {
      const m = getMoves(it.streamerSymbol)
      const flash = m && m.last && now() - m.at < FLASH_MS ? (m.last > 0 ? pal.upFlash : pal.downFlash) : undefined
      return { text: px(q?.last), color: fit.pct && fresh ? pal.strong : tone, bg: flash, bold: true }
    }
    return { text: pct(dayChangePct(q)), color: tone, bold: true }
  }
  return (
    <CanvasGrid
      rows={items.length}
      zoom={fit.zoom}
      rowHeight={fit.row}
      columns={columns}
      cell={cell}
      palette={pal}
      signals={signals}
      rowBackground={(r) => (items[r]?.symbol === selected ? pal.accentDim : undefined)}
      paintRow={
        fit.spark
          ? (canvas, r, y, width) => {
              const it = items[r]
              if (!it) return
              const q = getQuote(it.streamerSymbol)
              const x = width - WATCH.last - WATCH.pct - WATCH.spark
              drawSpark(canvas, it.streamerSymbol, x + 2, y + (fit.row - 22) / 2, 60, 22, q?.prevClose, pal)
            }
          : undefined
      }
      // under the swipe rows the row itself takes the tap: here a quick swipe would count as one
      onTap={
        onRemove
          ? undefined
          : (r) => {
              const it = items[r]
              if (it) onSelect(it)
            }
      }
      onLongPress={onEdit}
      rowLayer={onRemove ? <SwipeRows items={items} rowH={fit.row * fit.zoom} onSelect={onSelect} onRemove={onRemove} /> : null}
      testID="watch-canvas"
    />
  )
}

/** The same tap and swipe as the text rows: clear rows over the drawn ones, untouched by ticks. */
const SwipeRows = memo(function SwipeRows({
  items,
  rowH,
  onSelect,
  onRemove
}: {
  items: WatchItem[]
  rowH: number
  onSelect: (it: WatchItem) => void
  onRemove: (symbol: string) => void
}) {
  return items.map((it) => (
    <SwipeToRemove key={it.symbol} symbol={it.symbol} onRemove={onRemove}>
      <div style={{ height: rowH }} onClick={() => onSelect(it)} data-testid={`watch-swipe-${it.symbol}`} />
    </SwipeToRemove>
  ))
})

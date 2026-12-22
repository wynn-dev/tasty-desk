// Watchlists: synced with the server, live rows with flashes and sparklines.
// Two renderers (see docs/PERFORMANCE.md): native text rows, or one Skia
// canvas for the whole table.
import type { WatchItem } from '@tasty-desk/core/types'
import * as UI from 'one/ui'
import { useValue } from 'one/values'
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { instrumentOf, watchlists } from '../lib/data'
import { dayChange, dayChangePct, dir, pct, px, signed } from '../lib/format'
import { haptic } from '../lib/haptics'
import { moveSymbol, removeSymbol } from '../lib/lists'
import { getMoves, getQuote, isFresh, quoteTick, useFresh, useQuote, useQuoteClock, freshTick } from '../lib/quotes'
import { selectSymbol, ui, type CompactTab } from '../lib/state'
import { useStore } from '../lib/store'
import { useQuoteSubs } from '../lib/subs'
import { ensureSparks, sparkTick, sparkline } from '../lib/sparks'
import { clientRef } from '../lib/conn'
import { FixedList } from './FixedList'
import { CanvasGrid, type GridColumn, type SkContext } from './grid/CanvasGrid'
import type { GridPalette } from './grid/textCache'
import { useDark, usePalette, useGridMode } from './theme'
import { WatchEditor } from './WatchEditor'
import { SymbolSearch } from './SymbolSearch'
import { TEST_HOOKS } from '../lib/hooks'
import { noCanvas } from '../lib/testing'

const FLASH_MS = 350

export function Watchlist({ dense, openTab, testID = 'watchlist' }: { dense?: boolean; openTab?: CompactTab; testID?: string }) {
  const lists = useStore(watchlists)
  const current = useStore(ui, (s) => s.watchlist)
  const selected = useStore(ui, (s) => s.symbol.symbol)
  const list = lists.lists.find((l) => l.name === current) ?? lists.lists[0]
  const items = list?.items ?? []
  const [editing, setEditing] = useState(false)
  const [search, setSearch] = useState(false)
  const mode = useGridMode()
  const client = useStore(clientRef)
  const streamers = useMemo(() => items.map((i) => i.streamerSymbol), [items])
  useQuoteSubs(streamers)
  useEffect(() => {
    ensureSparks(streamers)
    const t = setInterval(() => ensureSparks(streamers), 60_000)
    return () => clearInterval(t)
  }, [streamers, client?.state])

  const select = useCallback(
    (it: WatchItem) => {
      haptic.select()
      selectSymbol(instrumentOf(it), openTab)
    },
    [openTab]
  )

  const rowH = dense ? 34 : 46
  return (
    <div className="panel grow" data-testid={testID}>
      <div className="paneHead">
        <UI.Scroll axis="x" style={{ flex: 1 }}>
          <div className="row" style={{ gap: 6 }}>
            {lists.lists.map((l) => (
              <button
                key={l.name}
                type="button"
                className={l.name === list?.name ? 'chip chipOn' : 'chip'}
                onClick={() => ui.set((s) => ({ ...s, watchlist: l.name }))}
              >
                {l.name.toUpperCase()}
              </button>
            ))}
          </div>
        </UI.Scroll>
        <button type="button" className="iconBtn" aria-label={editing ? 'Done' : 'Edit watchlist'} onClick={() => setEditing((e) => !e)}>
          {editing ? 'DONE' : 'EDIT'}
        </button>
        <button type="button" className="iconBtn" aria-label="Add symbol" data-testid="watch-add" onClick={() => setSearch(true)} style={{ fontSize: 20 }}>
          +
        </button>
      </div>
      <div className="thead">
        <span className="th" style={{ flex: 1, textAlign: 'left' }}>
          {editing ? 'Drag to reorder' : 'Symbol'} {lists.rev < 0 ? '· cached' : ''}
        </span>
        {!editing ? (
          <>
            {!dense ? <span className="th" style={{ width: 64 }} /> : null}
            <span className="th" style={{ width: 82 }}>Last</span>
            <span className="th" style={{ width: 74 }}>Chg %</span>
          </>
        ) : null}
      </div>
      {!items.length ? (
        <div className="col" style={{ padding: 24, alignItems: 'center', gap: 10 }}>
          <span className="muted">This list is empty.</span>
          <button type="button" className="btn btnSm" onClick={() => setSearch(true)}>
            Add a symbol
          </button>
        </div>
      ) : editing ? (
        <Editor key={list!.name} list={list!.name} items={items} selected={selected} />
      ) : mode === 'canvas' ? (
        <WatchCanvas items={items} rowH={rowH} dense={!!dense} selected={selected} onSelect={select} onEdit={() => setEditing(true)} />
      ) : (
        <FixedList
          items={items}
          rowHeight={rowH}
          keyOf={(i) => i.symbol}
          render={(it) => (
            <WatchRow item={it} rowH={rowH} dense={!!dense} selected={it.symbol === selected} list={list!.name} onSelect={select} />
          )}
        />
      )}
      <SymbolSearch open={search} onClose={() => setSearch(false)} list={list?.name ?? 'Main'} />
    </div>
  )
}

function Editor({ list, items, selected }: { list: string; items: WatchItem[]; selected: string }) {
  const dark = useDark()
  useQuoteClock()
  const rows = items.map(({ symbol, streamerSymbol }) => {
    const quote = getQuote(streamerSymbol)
    return { symbol, price: px(quote?.last), change: pct(dayChangePct(quote)), fresh: isFresh(streamerSymbol) }
  })
  return (
    <WatchEditor
      style={{ flex: 1 }}
      rows={rows}
      selected={selected}
      dark={dark}
      onReorder={(symbol, anchor, after) => {
        haptic.select()
        void moveSymbol(list, symbol, anchor, after)
      }}
      onRemove={(symbol) => {
        haptic.tap('medium')
        void removeSymbol(list, symbol)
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
  rowH,
  dense,
  selected,
  list,
  onSelect
}: {
  item: WatchItem
  rowH: number
  dense: boolean
  selected: boolean
  list: string
  onSelect: (it: WatchItem) => void
}) {
  const q = useQuote(item.streamerSymbol)
  const fresh = useFresh(item.streamerSymbol)
  const chg = dayChange(q)
  const cls = fresh ? dir(chg) : 'stale'
  const last = useFlash(q?.last, 'cell')
  const row = (
    <div className={selected ? 'tr trOn' : 'tr'} style={{ height: rowH }} onClick={() => onSelect(item)} data-testid={`watch-row-${item.symbol}`}>
      <div className="col" style={{ flex: 1 }}>
        <span className="sym">{item.symbol}</span>
        {!dense && q?.bid !== undefined ? (
          <span className="faint" style={{ fontSize: 10.5 }}>
            {px(q.bid)} × {px(q.ask)}
          </span>
        ) : null}
      </div>
      {!dense ? <Spark sym={item.streamerSymbol} last={q?.last} prevClose={q?.prevClose} /> : null}
      <span ref={last} className="cell" style={{ width: 82, height: rowH - 10 }}>
        <span className={fresh ? 'strong' : 'stale'} data-testid={`watch-last-${item.symbol}`}>
          {px(q?.last)}
        </span>
      </span>
      <span className={`c ${cls}`} style={{ width: 74, fontWeight: 600 }}>
        {dense ? pct(dayChangePct(q)) : <PctOrChg q={q} />}
      </span>
    </div>
  )
  // dense (desk) rows use EDIT for removal; swipe actions are for the phone layout
  if (dense) return row
  return (
    <UI.Swipeable.Root>
      {row}
      <UI.Swipeable.Actions edge="trailing">
        <UI.Swipeable.Action destructive onAction={() => void removeSymbol(list, item.symbol)}>
          Remove
        </UI.Swipeable.Action>
      </UI.Swipeable.Actions>
    </UI.Swipeable.Root>
  )
})

function PctOrChg({ q }: { q: ReturnType<typeof getQuote> }) {
  return (
    <span className="col" style={{ alignItems: 'flex-end' }}>
      <span>{pct(dayChangePct(q))}</span>
      <span style={{ fontSize: 10.5, opacity: 0.8 }}>{signed(dayChange(q))}</span>
    </span>
  )
}

function Spark({ sym, last, prevClose }: { sym: string; last?: number; prevClose?: number }) {
  const pal = usePalette()
  const still = useStore(noCanvas)
  const bump = useValue(0)
  useEffect(() => {
    bump.set(bump.get() + 1)
  }, [last, bump])
  const signals = useMemo(() => [sparkTick, bump], [bump])
  if (TEST_HOOKS && still) return <div style={{ width: 64, height: 24 }} />
  return (
    <div style={{ width: 64, height: 24 }}>
      <UI.Canvas width={64} height={24} signals={signals} draw={(c) => drawSpark(c, sym, 2, 2, 60, 20, prevClose, pal)} />
    </div>
  )
}

let sparkPaint: ReturnType<typeof UI.Drawing.Paint> | null = null
function drawSpark(c: SkContext, sym: string, x: number, y: number, w: number, h: number, base: number | undefined, pal: GridPalette) {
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
  rowH,
  dense,
  selected,
  onSelect,
  onEdit
}: {
  items: WatchItem[]
  rowH: number
  dense: boolean
  selected: string
  onSelect: (it: WatchItem) => void
  onEdit: () => void
}) {
  const pal = usePalette()
  const columns = useMemo<GridColumn[]>(
    () =>
      dense
        ? [
            { id: 'sym', width: 70, flex: true, align: 'left' },
            { id: 'last', width: 82, align: 'right' },
            { id: 'pct', width: 74, align: 'right' }
          ]
        : [
            { id: 'sym', width: 80, flex: true, align: 'left' },
            { id: 'spark', width: 64, align: 'left' },
            { id: 'last', width: 82, align: 'right' },
            { id: 'pct', width: 74, align: 'right' }
          ],
    [dense]
  )
  const signals = useMemo(() => [quoteTick, sparkTick, freshTick], [])
  const now = () => performance.now()
  const cell = (r: number, c: number) => {
    const it = items[r]
    if (!it) return null
    const q = getQuote(it.streamerSymbol)
    const fresh = isFresh(it.streamerSymbol)
    const id = columns[c].id
    if (id === 'sym') return { text: it.symbol, color: pal.strong, bold: true, size: 13.5 }
    if (id === 'spark') return null
    if (id === 'last') {
      const m = getMoves(it.streamerSymbol)
      const flash = m && m.last && now() - m.at < FLASH_MS ? (m.last > 0 ? pal.upFlash : pal.downFlash) : undefined
      return { text: px(q?.last), color: fresh ? pal.strong : pal.stale, bg: flash, bold: true }
    }
    const ch = dayChange(q)
    return { text: pct(dayChangePct(q)), color: !fresh ? pal.stale : ch === undefined || ch === 0 ? pal.muted : ch > 0 ? pal.up : pal.down, bold: true }
  }
  const sparkX = dense ? -1 : null
  return (
    <CanvasGrid
      rows={items.length}
      rowHeight={rowH}
      columns={columns}
      cell={cell}
      palette={pal}
      signals={signals}
      rowBackground={(r) => (items[r]?.symbol === selected ? pal.accentDim : undefined)}
      paintRow={
        sparkX === null
          ? (canvas, r, y, width) => {
              const it = items[r]
              if (!it) return
              const q = getQuote(it.streamerSymbol)
              const x = width - 82 - 74 - 64
              drawSpark(canvas, it.streamerSymbol, x + 2, y + (rowH - 22) / 2, 60, 22, q?.prevClose, pal)
            }
          : undefined
      }
      onTap={(r) => {
        const it = items[r]
        if (it) onSelect(it)
      }}
      onLongPress={() => {
        // long-press opens edit mode (reorder, remove) like the system lists
        haptic.tap('medium')
        onEdit()
      }}
      testID="watch-canvas"
    />
  )
}

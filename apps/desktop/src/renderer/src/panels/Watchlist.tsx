import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { Instrument, Quote, WatchItem } from '@shared/types'
import { nameOfSymbol } from '@shared/symbols'
import { applyEdit, mergeImported, NAME_MAX, newListError, renamedTo, type WatchlistEdit } from '@shared/watchlists'
import { alertItem, bare, closeItem, columnMenu, copyItem, fillNew, showItems, watchItem } from '../actions'
import { tasty } from '../api'
import {
  clipToBox,
  COLOR_CELL,
  COLOR_DOWN,
  COLOR_MUTED,
  COLOR_TEXT,
  COLOR_UP,
  drawNumericRight,
  getGridTheme,
  GRID_FLASH_MS,
  headText,
  onDensity,
  snapH,
  tryGetNumericAtlas,
  type NumericAtlas
} from '../components/canvasGrid'
import { bindCanvasPress } from '../components/canvasPress'
import { AlertOn } from '../components/Alerts'
import { ColumnPicker } from '../components/ColumnPicker'
import { atMenuPlace, menuPlace, openMenu } from '../components/ContextMenu'
import { cleanError, Empty, Icon, LinkPicker, SymbolInput, Toolbar } from '../components/common'
import { inUse, LATE } from '../components/heldOrder'
import { useKeepPlace } from '../components/keepPlace'
import { holdOrder, nextSort, sortRows } from '../components/sort'
import { fmtInt, fmtPct, fmtPrice, fmtSigned } from '../format'
import { useLook } from '../look'
import { pickLinked, useLinked, useWatchlists, watchlistsBox } from '../store/app'
import { watchlistColumns } from '../store/columns'
import { getQuote, onQuoteFlush, subscribeQuote, useQuoteSubscriptions } from '../store/quotes'
import { copyItems, rowsText } from '../tableText'
import { onUndo } from '../undo'
import type { BaseParams, PanelProps } from './types'
import { layoutCols, WATCHLIST_COLUMNS, type ColId, type ColSpec, type TextWidths, type WatchlistColumnId } from './watchlistLayout'
import { moveTo, pricesOf, sortValue, stepOf, Steps, type Step, type WatchSort } from './watchlistOrder'

const COLUMN_GROUPS = [{ columns: WATCHLIST_COLUMNS }]

/** A sorted list moves its rows by itself this often; once a hand was in it, as soon as that is gone. */
const RESORT_MS = 3000
/** Sooner while prices are still coming in, but not for longer than this. */
const FILL_MS = 5000
/** How long "AAPL removed · Undo" stays. */
const PILL_MS = 6000
/** The row that was added or put back is marked for this long, then the mark fades. */
const MARK_MS = 900
const FADE_MS = 500
/** A press that moves this far up or down takes the row along. */
const DRAG_PX = 6
/** After a removal the next row is under the resting pointer: a double click must not remove that one too. */
const TWICE_MS = 400

const nameOfColumn = (id: ColId) => WATCHLIST_COLUMNS.find((c) => c.id === id)?.name ?? 'Symbol'
const has = (lists: { name: string }[], name: string) => lists.some((l) => l.name === name)

export interface WatchlistParams extends BaseParams {
  list?: string
  /** how each list is sorted; one that isn't in here is in its own order */
  sorts?: (WatchSort & { list: string })[]
}

type Head = Pick<ColSpec, 'id' | 'x' | 'w'>

export function Watchlist({ params, update, setTitle }: PanelProps<WatchlistParams>) {
  const linked = useLinked(params.link)
  const look = useLook()
  const columns = watchlistColumns.use()
  /** the headings that have room, where they are drawn */
  const [heads, setHeads] = useState<Head[]>([])
  /** in use, its rows are not in the order of its heading any more */
  const [late, setLate] = useState(false)
  /** the heading the pointer is on, kept while it rests there and the list is set up again */
  const over = useRef<ColId | ''>('')
  const { lists, locked, problem } = useWatchlists()
  const before = useRef(lists)
  /** The name a list has now: the panel follows it when it is renamed, on any device. Undefined when it is gone. */
  const nameNow = (name: string) => (has(lists, name) ? name : renamedTo(before.current, lists, name))
  const wanted = params.list && nameNow(params.list)
  const current = lists.find((l) => l.name === wanted) ?? lists[0]
  const items = current?.items ?? []
  const picked = params.sorts?.find((s) => nameNow(s.list) === current?.name)
  // Nothing is sorted by a column that isn't shown.
  const sort: WatchSort | undefined = picked && (picked.by === 'sym' || columns.includes(picked.by)) ? picked : undefined
  const [err, setErr] = useState<string | null>(null)
  const [note, setNote] = useState<string | null>(null)
  const [importing, setImporting] = useState(false)
  /** the name being typed for a new list, or for the one called `from` */
  const [form, setForm] = useState<{ name: string; from?: string } | null>(null)
  /** The list made last in this panel, and the one shown before it. It opens as soon as there is one, before the server has it. */
  const made = useRef<{ list: string; was?: string; open?: boolean; saved?: boolean } | null>(null)
  const steps = useState(() => new Steps())[0]
  /** the line at the bottom: what was just removed, or why a row can't be moved */
  const [pill, setPill] = useState<{ gone: Step } | 'sorted' | null>(null)
  const [pillHeld, setPillHeld] = useState(false)

  const panelRef = useRef<HTMLDivElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)

  const allSyms = useMemo(() => items.map((i) => i.streamerSymbol), [items])
  useQuoteSubscriptions(allSyms)

  useEffect(() => setTitle(current ? `Watchlist · ${current.name}` : 'Watchlist'), [current?.name, setTitle])

  // Each list keeps its place, also under a new name.
  const places = useRef({ of: new Map<string, number>(), next: 0, shown: '' })
  const placeOf = (name: string) => {
    const p = places.current
    const was = has(lists, p.shown) || nameNow(p.shown) !== name ? undefined : p.of.get(p.shown)
    if (!p.of.has(name)) p.of.set(name, was ?? p.next++)
    p.shown = name
    return p.of.get(name)!
  }
  const place = current ? placeOf(current.name) : -1
  const savePlace = useKeepPlace(scrollRef, String(place), items.length > 0)

  // All that is kept by a list's name goes along when it is renamed. When the panel's own list is deleted, it shows the first one.
  useEffect(() => {
    if (before.current === lists) return
    const { of } = places.current
    for (const [name, at] of [...of]) {
      const now = nameNow(name)
      if (now === name) continue
      of.delete(name)
      if (now) of.set(now, at)
    }
    steps.renamed(nameNow)
    if (form?.from && nameNow(form.from) !== form.from) closeForm()
    const next: Partial<WatchlistParams> = {}
    if (params.sorts?.some((s) => (nameNow(s.list) ?? s.list) !== s.list)) next.sorts = params.sorts.map((s) => ({ ...s, list: nameNow(s.list) ?? s.list }))
    const name = params.list
    const m = made.current
    if (m && !m.open && has(lists, m.list)) {
      m.open = true
      next.list = m.list
      closeForm()
    } else if (name && !has(lists, name) && has(before.current, name)) {
      const list = nameNow(name)
      if (list) next.list = list
      // The server did not take it: `edit` says why.
      else if (m?.list === name && !m.saved) next.list = m.was
      else setNote(`“${name}” was deleted.`)
    }
    before.current = lists
    if (next.list || next.sorts) update(next)
  }, [lists])

  // A new list is empty: what is typed next is a symbol for it.
  useLayoutEffect(() => {
    if (!form && made.current?.open) panelRef.current!.querySelector<HTMLInputElement>('.symbol-input input')!.focus()
  }, [form])

  // The reason an edit failed is out of date once the server is back, or gone.
  useEffect(() => setErr(null), [locked])

  /** Change the lists on every device; false, with the reason shown, when that was not saved. */
  const edit = async (e: WatchlistEdit) => {
    setErr(null)
    try {
      await tasty.editWatchlists(e)
      return true
    } catch (x) {
      setErr(cleanError(x))
      return false
    }
  }

  /** A change that Undo takes back. */
  const change = (e: WatchlistEdit & { op: 'add' | 'remove' | 'move' }) => {
    const step = stepOf(e, lists.find((l) => l.name === e.list)?.items ?? [])
    if (step) steps.did(step)
    return { step, saved: edit(e) }
  }

  /** The row to bring into view and mark once it is drawn. `at`: since when it is marked. `below`: the rows that stood above it. */
  const found = useRef<{ list: string; symbol: string; at?: number; below?: string[] } | null>(null)
  const add = (inst: Instrument) => {
    const list = current?.name ?? 'Main'
    const mark = (found.current = { list, symbol: inst.symbol })
    // Already in the list: this only shows where.
    if (items.some((i) => i.symbol === inst.symbol)) return grid.current?.reveal()
    void change({ op: 'add', list, item: toItem(inst) }).saved.then((ok) => !ok && found.current === mark && (found.current = null))
  }

  /** when and where a click last removed a row */
  const removed = useRef({ at: -TWICE_MS, x: 0, y: 0 })
  /** `list`: a menu that was opened on another list is still about that one. */
  const remove = ({ symbol }: WatchItem, list = current?.name) => {
    if (list === undefined) return
    const here = list === current?.name
    const rows = here && grid.current?.rows()
    // The rows go with the last one: ⌘Z still has to reach this panel.
    if (here && items.length === 1) panelRef.current?.focus({ preventScroll: true })
    const { step } = change({ op: 'remove', list, symbol })
    if (!step) return
    if (rows) step.below = rows.slice(0, rows.findIndex((i) => i.symbol === symbol)).map((i) => i.symbol).reverse()
    setPill({ gone: step })
  }

  /** Undo or Redo: the last change to this list, or `only` that one. */
  const go = async (what: 'undo' | 'redo', only?: Step) => {
    // Not now: what the server has may differ, and then this step would be passed over for good.
    if (locked) return setErr(locked)
    const step = current && steps.take(what, current.name, lists, only)
    if (!step) return
    const e = step[what]
    if (e.op === 'remove') {
      if (what === 'redo') setPill({ gone: step })
    } else if (e.op === 'add' || e.op === 'move') found.current = { list: step.list, symbol: e.op === 'add' ? e.item.symbol : e.symbol, below: step.below }
    const mark = found.current
    if (await edit(e)) return
    steps.failed(what, step)
    if (found.current === mark) found.current = null
  }
  useEffect(() => onUndo(panelRef.current!, (what) => void act.current.go(what)), [])

  useEffect(() => {
    if (!pill || pillHeld) return
    const t = setTimeout(() => setPill(null), PILL_MS)
    return () => clearTimeout(t)
  }, [pill, pillHeld])
  // Not (any more) removed: put back here or on another device, or never saved.
  const gone = pill && pill !== 'sorted' && pill.gone.list === current?.name && applyEdit(lists, pill.gone.undo) !== lists ? pill.gone : null

  const sortBy = (next: WatchSort | undefined) => {
    if (!current) return
    setPill((p) => (p === 'sorted' ? null : p))
    // an empty list has no rows to scroll
    if (scrollRef.current) scrollRef.current.scrollTop = 0
    const others = (params.sorts ?? []).filter((s) => s.list !== current.name && has(lists, s.list))
    update({ sorts: next ? [...others, { by: next.by, dir: next.dir, list: current.name }] : others })
  }
  const sortByColumn = (by: WatchSort['by']) => sortBy(nextSort(sort, by, by === 'sym' ? 'asc' : 'desc'))

  useEffect(() => {
    if (!note) return
    const t = setTimeout(() => setNote(null), 5000)
    return () => clearTimeout(t)
  }, [note])

  const importRemote = async () => {
    setErr(null)
    setNote(null)
    setImporting(true)
    try {
      const remote = await tasty.remoteWatchlists()
      // The lists as they are now: they may have changed while tastytrade answered.
      const now = watchlistsBox.get().lists
      const added = mergeImported(now, remote).length - now.length
      if (added && !(await edit({ op: 'import', lists: remote }))) return
      setNote(added ? `Imported ${added} ${added === 1 ? 'list' : 'lists'}.` : 'Nothing new to import.')
    } catch (e) {
      setErr(cleanError(e))
    } finally {
      setImporting(false)
    }
  }

  const openForm = (from?: string) => {
    setErr(null)
    setNote(null)
    made.current = null
    setForm({ name: from ?? '', from })
  }
  const closeForm = () => {
    // the keyboard goes on in the list
    if (document.activeElement?.closest('.new-list')) (scrollRef.current ?? panelRef.current)?.focus({ preventScroll: true })
    setForm(null)
    setErr(null)
  }

  const saveForm = async () => {
    if (!form) return
    const { from } = form
    const name = form.name.trim()
    if (name === from) return closeForm()
    const bad = newListError(lists, name, from)
    if (bad) return setErr(bad)
    if (from !== undefined) {
      // This panel and every other one follow by themselves.
      if (await edit({ op: 'rename', list: from, to: name })) closeForm()
      return
    }
    const m: NonNullable<typeof made.current> = { list: name, was: current?.name }
    made.current = m
    m.saved = await edit({ op: 'create', list: name })
    if (!m.saved && !m.open) made.current = null
  }

  const deleteList = async () => {
    if (!current || !confirm(`Delete watchlist "${current.name}" on all your devices?`)) return
    if (await edit({ op: 'delete', list: current.name })) update({ list: undefined })
  }

  // Keep latest props in refs so canvas loop never tears down on selection changes.
  /** the picked symbol; without a link, the one marked by keyboard */
  const selectedSymRef = useRef(linked?.symbol)
  const redrawRef = useRef<() => void>(() => {})

  useEffect(() => {
    if (selectedSymRef.current !== linked?.symbol) {
      selectedSymRef.current = linked?.symbol
      redrawRef.current()
    }
  }, [linked?.symbol, params.link])

  const columnsRef = useRef(columns)
  const relayoutRef = useRef<() => void>(() => {})
  useLayoutEffect(() => {
    if (columnsRef.current === columns) return
    columnsRef.current = columns
    relayoutRef.current()
  }, [columns])

  /** What the canvas knows and the rest of the panel needs. */
  const grid = useRef<{ rows: () => WatchItem[]; show: (at: number) => void; reveal: () => void } | null>(null)
  // The latest of what the canvas calls, so that it isn't set up again for each.
  const latest = { locked, setErr, remove, sortByColumn, go, move: (e: WatchlistEdit & { op: 'move' }) => change(e).saved, sorted: () => setPill('sorted') }
  const act = useRef(latest)
  act.current = latest

  const visible = columns.filter((id) => heads.some((h) => h.id === id))
  const shown = useRef({ list: current?.name, visible })
  shown.current = { list: current?.name, visible }
  /** a row as it is drawn, for what is copied */
  const cells = (item: WatchItem) => ['sym' as const, ...shown.current.visible].map((id) => watchText(id, item.symbol, getQuote(item.streamerSymbol)))
  const table = () => [['Symbol', ...WATCHLIST_COLUMNS.filter((c) => shown.current.visible.includes(c.id)).map((c) => c.name)], ...(grid.current?.rows() ?? []).map(cells)]

  /** On a row, or without one on a heading. About the symbol in its list, wherever its row goes meanwhile. */
  const onMenu = (e: MouseEvent, item?: WatchItem, column?: ColSpec['id']) => {
    if (!item) {
      const at = (e.target as Element).closest('.panel')!
      const c = WATCHLIST_COLUMNS.find((c) => c.id === column)
      return openMenu(e, () => c && !watchlistColumns.get().includes(c.id) ? `${c.name} is no longer shown here.` : columnMenu(at, column === 'sym' ? 'Symbol' : c?.name, c && (() => watchlistColumns.set(watchlistColumns.get().filter((id) => id !== c.id)))))
    }
    const list = current!.name
    const { symbol } = item
    const instrument = bare(symbol, item.instrumentType, item.streamerSymbol)
    openMenu(e, () => {
      const now = watchlistsBox.get()
      if (!now.lists.find((l) => l.name === list)?.items.some((i) => i.symbol === symbol)) return `${nameOfSymbol(symbol)} is no longer in ${list}.`
      // Copied is what the panel shows. Another list, with other prices, is not what this menu is about.
      const elsewhere = shown.current.list === list ? undefined : `This panel now shows ${shown.current.list ?? 'no list'}, not ${list}.`
      return {
        title: nameOfSymbol(symbol),
        items: [
          { label: 'Buy in ticket', act: () => fillNew(params.link, instrument, 'buy') },
          { label: 'Sell in ticket', act: () => fillNew(params.link, instrument, 'sell') },
          closeItem(params.link, symbol),
          'line',
          ...showItems(params.link, symbol),
          'line',
          alertItem(symbol),
          watchItem(instrument, list),
          { label: `Remove from ${list}`, disabled: now.locked, act: () => act.current.remove(item, list) },
          'line',
          copyItem(symbol),
          ...copyItems(() => cells(item), table).map((i) => ({ ...i, disabled: elsewhere }))
        ]
      }
    })
  }
  const menuRef = useRef(onMenu)
  menuRef.current = onMenu

  /**
   * ↑ and ↓ pick the row above or below the picked one, as a click on it would; from no row, the first or the last.
   * Without a link they only mark it, for its menu and ⌘C. With ⌥ they move that row.
   */
  const onKey = (e: React.KeyboardEvent) => {
    const rows = grid.current?.rows()
    if (!rows?.length) return
    const at = rows.findIndex((i) => i.symbol === selectedSymRef.current)
    if (e.metaKey && e.key === 'c' && !e.altKey && !e.ctrlKey && !e.shiftKey) {
      if (at >= 0) tasty.copyText(rowsText([cells(rows[at])]))
      return
    }
    if ((e.key !== 'ArrowUp' && e.key !== 'ArrowDown') || e.metaKey || e.ctrlKey || e.shiftKey) return
    e.preventDefault()
    const down = e.key === 'ArrowDown'
    if (e.altKey) {
      if (at < 0) return
      if (sort) return setPill('sorted')
      const move = moveTo(current!.name, items, at, down ? at + 2 : at - 1)
      if (!move) return
      grid.current!.show(at + (down ? 1 : -1))
      void act.current.move(move)
      return
    }
    const r = at < 0 ? (down ? 0 : rows.length - 1) : Math.min(rows.length - 1, Math.max(0, at + (down ? 1 : -1)))
    grid.current!.show(r)
    if (r === at) return
    if (params.link !== 'none') return pickRow(rows[r])
    selectedSymRef.current = rows[r].symbol
    redrawRef.current()
  }
  const pickRow = ({ symbol, instrumentType, streamerSymbol }: WatchItem) => pickLinked(params.link, { symbol, instrumentType, streamerSymbol })

  const sortKey = sort ? `${sort.by} ${sort.dir}` : ''
  /** the rows as they are drawn, and of which list and sort */
  const drawn = useRef<{ view: string; rows: WatchItem[] }>({ view: '', rows: [] })

  useLayoutEffect(() => {
    const scrollEl = scrollRef.current
    const canvas = canvasRef.current
    if (!scrollEl || !canvas || !items.length) return
    const ctx = canvas.getContext('2d', { alpha: false })
    if (!ctx) return
    const theme = getGridTheme()
    const { row: ROW_H, head: HEADER_H, padX: PAD_X } = theme

    const n = items.length
    // Per-row state: prev values + flash directions/expiries for [last, bid, ask] (3 slots/row)
    const prevVals = new Float64Array(n * 3).fill(NaN)
    const flashDir = new Int8Array(n * 3)
    const flashExp = new Float64Array(n * 3)
    const seeded = new Uint8Array(n)
    // Per-cell drawn cache for incremental cell-only redraws (9 data slots/row)
    const COL_SLOTS = 9
    const drawnText = new Array<string>(n * COL_SLOTS)
    const drawnColor = new Array<string>(n * COL_SLOTS)
    const drawnFlash = new Int8Array(n * COL_SLOTS)
    const drawnBg = new Int8Array(n).fill(-1) // -1 = not drawn yet, 0 = normal, 1 = hover, 2 = selected
    const dirtyRows = new Set<number>()

    let width = 0
    let height = 0
    let dpr = window.devicePixelRatio || 1
    let atlas: NumericAtlas | null = tryGetNumericAtlas(dpr, theme)
    let cols: ColSpec[] = []
    // Widest text per column, in characters; a longer number widens its column (or drops a lesser one).
    const chars = [0, 6, 5, 6, 6, 6, 6, 6, 6]
    let digitW = 7
    let symW: number[] = []
    let outgrown = false
    let scrollTop = scrollEl.scrollTop
    let hoverRow = -1
    let hoverRemove = false
    if (!canvas.matches(':hover')) over.current = ''
    let fullDirty = true
    /** the row that is marked, until its mark has faded */
    let markRow = -1
    let markAt = 0
    let markTimer = 0
    /** a press on a row, and once it moved (`on`) the row it takes along; `dead`: it can neither move nor click any more */
    let drag: { id: number; r: number; y: number; clientY: number; from: number; on: boolean; dead: boolean } | null = null
    let scrolledAt = 0

    // Rows are kept by their place in the list (r). Where each is drawn is another matter: `order[p]` is the row at place p.
    let order: number[] = []
    const placeOfRow = new Int32Array(n)
    const view = `${place} ${sortKey}`
    const setOrder = (next: number[]) => {
      order = next
      for (let p = 0; p < n; p++) placeOfRow[order[p]] = p
      drawn.current = { view, rows: order.map((r) => items[r]) }
      fullDirty = true
    }
    const own = items.map((_, r) => r)
    const began = performance.now()
    /** when the rows were last sorted, if no hand was in the list since */
    let sortedAt = inUse(scrollEl) ? -Infinity : began
    let missing = false
    const sorted = () => {
      missing = false
      return sortRows(own, sort, (r, by) => {
        const v = sortValue(items[r], getQuote(items[r].streamerSymbol), by)
        if (v === undefined) missing = true
        return v
      })
    }
    /** The rows as they were, for a list that changed while it is in use: a new one last, one that was put back where it stood. */
    const held = () => {
      const syms = holdOrder(drawn.current.rows.map((i) => i.symbol), items.map((i) => i.symbol))
      const back = found.current
      if (back?.below && !back.at && syms.at(-1) === back.symbol) {
        syms.pop()
        const under = back.below.find((s) => syms.includes(s))
        syms.splice(under === undefined ? 0 : syms.indexOf(under) + 1, 0, back.symbol)
      }
      const at = new Map(syms.map((s, p) => [s, p]))
      return own.slice().sort((a, b) => at.get(items[a].symbol)! - at.get(items[b].symbol)! || a - b)
    }
    const holds = !!sort && drawn.current.view === view && inUse(scrollEl)
    let isLate = holds && late
    setLate(isLate)
    // the buttons of the headings are for the keyboard: under the pointer is the canvas
    const tip = () => void (canvas.title = isLate && over.current === sort?.by ? LATE : '')
    tip()
    setOrder(!sort ? own : holds ? held() : sorted())
    let raf = 0
    let flashTimer: number | null = null
    let destroyed = false

    const schedule = () => {
      if (!raf && !destroyed) raf = requestAnimationFrame(paint)
    }

    const scheduleFlashFallback = () => {
      if (flashTimer !== null) return
      let soonest = Infinity
      for (let i = 0; i < flashExp.length; i++) {
        if (flashDir[i] !== 0 && flashExp[i] < soonest) soonest = flashExp[i]
      }
      if (soonest === Infinity) return
      const delay = Math.max(120, soonest - performance.now())
      flashTimer = window.setTimeout(() => {
        flashTimer = null
        sweepExpired()
      }, delay)
    }

    const sweepExpired = () => {
      if (flashTimer !== null) {
        clearTimeout(flashTimer)
        flashTimer = null
      }
      const now = performance.now()
      let anyActive = false
      let changed = false
      for (let r = 0; r < n; r++) {
        const base = r * 3
        let rowExpired = false
        for (let k = 0; k < 3; k++) {
          const idx = base + k
          if (flashDir[idx] !== 0) {
            if (now >= flashExp[idx]) {
              flashDir[idx] = 0
              rowExpired = true
            } else {
              anyActive = true
            }
          }
        }
        if (rowExpired) {
          dirtyRows.add(r)
          changed = true
        }
      }
      if (changed) schedule()
      if (anyActive) scheduleFlashFallback()
    }

    const updateFlash = (idx: number, val: number | undefined, isSeeded: boolean, now: number) => {
      const prev = prevVals[idx]
      const cur = val !== undefined && Number.isFinite(val) ? val : NaN
      prevVals[idx] = cur
      if (isSeeded && prev === prev && cur === cur && cur !== prev) {
        flashDir[idx] = cur > prev ? 1 : -1
        flashExp[idx] = now + GRID_FLASH_MS
        scheduleFlashFallback()
      }
    }

    const relayout = () => {
      outgrown = false
      const px = (slot: number) => chars[slot] * digitW
      // "%" is wider than a digit
      const text: TextWidths = { sym: Math.max(42, ...symW), last: px(1), chg: px(2), pct: px(3) + 5, bid: px(4), ask: px(5), vol: px(6), high: px(7), low: px(8) }
      cols = layoutCols(width, text, PAD_X, columnsRef.current, sort?.by)
      const next = cols.filter((c) => c.id !== 'act').map(({ id, x, w }) => ({ id, x, w }))
      setHeads((was) => (JSON.stringify(was) === JSON.stringify(next) ? was : next))
      fullDirty = true
    }

    /** The symbol as it fits its column. */
    const fitSymbol = (r: number, w: number) => {
      const s = nameOfSymbol(items[r].symbol)
      if (symW[r] <= w) return s
      let n = s.length - 1
      while (n > 0 && ctx.measureText(`${s.slice(0, n)}…`).width > w) n--
      return n > 0 ? `${s.slice(0, n)}…` : ''
    }

    const drawHeader = () => {
      ctx.fillStyle = theme.headBg
      ctx.fillRect(0, 0, width, HEADER_H)
      ctx.font = theme.fontHead
      ctx.fillStyle = theme.headInk
      ctx.textBaseline = 'middle'
      const midY = HEADER_H / 2
      for (let i = 0; i < cols.length; i++) {
        const c = cols[i]
        if (!c.label) continue
        ctx.textAlign = theme.headCenter ? 'center' : c.align
        const tx = theme.headCenter ? c.x + c.w / 2 : c.align === 'left' ? c.x + PAD_X : c.x + c.w - PAD_X
        const label = headText(theme, c.label)
        const by = sort?.by === c.id
        ctx.fillStyle = by || over.current === c.id ? theme.textStrong : theme.headInk
        ctx.fillText(label, tx, midY)
        if (!by) continue
        // As in the other tables (SortTh): beside its label, which stays where it is; before a number's, after a name's.
        const w = ctx.measureText(label).width
        const start = theme.headCenter ? tx - w / 2 : c.align === 'left' ? tx : tx - w
        const ax = c.align === 'left' ? start + w + 2.5 : start - 8.5
        const [tip, base] = sort!.dir === 'asc' ? [midY - 2.5, midY + 2] : [midY + 2.5, midY - 2]
        ctx.beginPath()
        ctx.moveTo(ax + 3, tip)
        ctx.lineTo(ax + 6, base)
        ctx.lineTo(ax, base)
        ctx.closePath()
        ctx.lineWidth = 1
        ctx.strokeStyle = theme.textStrong
        if (isLate) ctx.stroke()
        else ctx.fill()
      }
      if (theme.colLine) {
        ctx.fillStyle = theme.headLine
        for (const c of cols) ctx.fillRect(c.x + c.w - 1, 0, 1, HEADER_H)
      }
      ctx.strokeStyle = theme.headLine
      ctx.lineWidth = 1
      ctx.beginPath()
      const by = snapH(HEADER_H, dpr)
      ctx.moveTo(0, by)
      ctx.lineTo(width, by)
      ctx.stroke()
    }

    const drawRow = (r: number, y: number, forceFull: boolean) => {
      const item = items[r]
      const q = getQuote(item.streamerSymbol)
      const isSelected = selectedSymRef.current === item.symbol
      const isHover = hoverRow === r
      const bgMode = isSelected ? 2 : isHover ? (hoverRemove ? 3 : 1) : 0
      // the mark lies over the whole row
      const full = forceFull || r === markRow || drawnBg[r] !== bgMode
      drawnBg[r] = bgMode

      const ground = isSelected ? theme.selected : (placeOfRow[r] & 1 && theme.zebra) || theme.panel
      if (full) {
        ctx.fillStyle = ground
        ctx.fillRect(0, y, width, ROW_H)
        if (isHover && !isSelected) {
          ctx.fillStyle = theme.hover
          ctx.fillRect(0, y, width, ROW_H)
        }
      }

      const { chg } = pricesOf(q)
      const dir = chg === undefined || !Number.isFinite(chg) ? 0 : Math.sign(chg)
      const dirColor = dir === 0 ? theme.text : dir > 0 ? theme.up : theme.down
      const dirColorRow = dir === 0 ? COLOR_TEXT : dir > 0 ? COLOR_UP : COLOR_DOWN
      const base = r * 3
      const cellBase = r * COL_SLOTS
      const midY = y + ROW_H / 2
      ctx.textBaseline = 'middle'
      let curFont = ''
      let curAlign: CanvasTextAlign | '' = ''

      for (let i = 0; i < cols.length; i++) {
        const c = cols[i]
        if (c.id === 'act') {
          if (full && isHover) {
            const cx = c.x + c.w - Math.min(11, c.w / 2)
            const cy = midY
            ctx.strokeStyle = hoverRemove ? theme.text : theme.muted
            ctx.lineWidth = 1.2
            ctx.beginPath()
            ctx.moveTo(cx - 3, cy - 3)
            ctx.lineTo(cx + 3, cy + 3)
            ctx.moveTo(cx + 3, cy - 3)
            ctx.lineTo(cx - 3, cy + 3)
            ctx.stroke()
          }
          continue
        }

        const txt = watchText(c.id, item.symbol, q)
        let color = theme.text
        let colorRow = COLOR_TEXT
        let bold = false
        let fDir = 0
        let slot = 0
        /** the cell's own ground, in a look that has one there */
        let own = ''
        switch (c.id) {
          case 'sym':
            slot = 0
            bold = true
            own = theme.symBg && isSelected ? theme.accent : theme.symBg
            color = theme.symInk
            break
          case 'last':
            slot = 1
            color = dirColor
            colorRow = dirColorRow
            fDir = flashDir[base]
            break
          case 'chg':
            slot = 2
            color = dirColor
            colorRow = dirColorRow
            own = dir > 0 ? theme.upCell : dir < 0 ? theme.downCell : ''
            break
          case 'pct':
            slot = 3
            color = dirColor
            colorRow = dirColorRow
            own = dir > 0 ? theme.upCell : dir < 0 ? theme.downCell : ''
            break
          case 'bid':
            slot = 4
            own = theme.bidBg
            fDir = flashDir[base + 1]
            break
          case 'ask':
            slot = 5
            own = theme.askBg
            fDir = flashDir[base + 2]
            break
          case 'vol':
            slot = 6
            color = theme.muted
            colorRow = COLOR_MUTED
            break
          case 'high':
            slot = 7
            color = theme.muted
            colorRow = COLOR_MUTED
            break
          case 'low':
            slot = 8
            color = theme.muted
            colorRow = COLOR_MUTED
            break
        }

        if (txt.length > chars[slot] && slot !== 0) {
          chars[slot] = txt.length
          outgrown = true
        }

        if ((own && dir && (slot === 2 || slot === 3)) || (fDir && theme.flashInk)) {
          color = theme.cellInk
          colorRow = COLOR_CELL
        }

        const ci = cellBase + slot
        if (!full && drawnText[ci] === txt && drawnColor[ci] === own + color && drawnFlash[ci] === fDir) continue
        drawnText[ci] = txt
        drawnColor[ci] = own + color
        drawnFlash[ci] = fDir

        if (!full) {
          ctx.fillStyle = ground
          ctx.fillRect(c.x, y, c.w, ROW_H - 1)
          if (isHover && !isSelected) {
            ctx.fillStyle = theme.hover
            ctx.fillRect(c.x, y, c.w, ROW_H - 1)
          }
        }
        if (own) {
          ctx.fillStyle = own
          ctx.fillRect(c.x, y, c.w, ROW_H - 1)
        }
        if (fDir !== 0) {
          ctx.fillStyle = fDir > 0 ? theme.upFlash : theme.downFlash
          ctx.fillRect(c.x, y, c.w, ROW_H - 1)
        }
        if (theme.colLine) {
          ctx.fillStyle = theme.colLine
          ctx.fillRect(c.x + c.w - 1, y, 1, ROW_H - 1)
        }

        const tx = c.align === 'left' ? c.x + PAD_X : c.x + c.w - PAD_X
        const a = atlas ?? (atlas = tryGetNumericAtlas(dpr, theme))
        if (!bold && c.align === 'right' && a && drawNumericRight(ctx, a, txt, colorRow, tx, midY)) continue
        const f = bold ? theme.fontBold : theme.font
        if (f !== curFont) ctx.font = curFont = f
        ctx.fillStyle = color
        if (c.align !== curAlign) ctx.textAlign = curAlign = c.align
        ctx.fillText(bold ? fitSymbol(r, c.w - PAD_X - 2) : txt, tx, midY)
      }

      if (full && isSelected) {
        ctx.fillStyle = theme.accent
        ctx.fillRect(0, y, 2, ROW_H)
      }
      if (full) {
        ctx.fillStyle = theme.rowBorder
        ctx.fillRect(0, y + ROW_H - 1, width, 1)
      }
      if (r === markRow) {
        const left = Math.min(1, (MARK_MS + FADE_MS - (performance.now() - markAt)) / FADE_MS)
        ctx.fillStyle = theme.accent
        ctx.globalAlpha = Math.max(0, left) * 0.22
        ctx.fillRect(0, y, width, ROW_H - 1)
        ctx.globalAlpha = Math.max(0, left)
        ctx.fillRect(0, y, 3, ROW_H - 1)
        ctx.globalAlpha = 1
      }
    }

    /** Its mark stays, fades and goes; only while it fades does it take a frame each time. */
    const ageMark = () => {
      if (markRow < 0) return
      const age = performance.now() - markAt
      const fades = !matchMedia('(prefers-reduced-motion: reduce)').matches
      if (age >= MARK_MS + (fades ? FADE_MS : 0)) {
        dirtyRows.add(markRow)
        drawnBg[markRow] = -1
        markRow = -1
        // the next one may be waiting for its row
        if (found.current?.at) found.current = null
        schedule()
      } else if (age >= MARK_MS) {
        dirtyRows.add(markRow)
        schedule()
      } else if (!markTimer) {
        markTimer = window.setTimeout(() => {
          markTimer = 0
          ageMark()
        }, MARK_MS - age)
      }
    }

    const paint = () => {
      raf = 0
      if (drag?.on) followDrag()
      ageMark()
      paintOnce()
      if (!outgrown) return
      relayout()
      paintOnce()
    }

    /** Scroll by hand of the panel itself: what is drawn and clicked follows at once. */
    const scrollTo = (top: number) => {
      scrollEl.scrollTop = top
      onScroll()
    }
    /** The whole row at this place comes into view, below the heading; `middle`: with the rows around it. */
    const show = (p: number, middle = false) => {
      const top = p * ROW_H
      const page = scrollEl.clientHeight - HEADER_H
      if (top >= scrollEl.scrollTop && top + ROW_H <= scrollEl.scrollTop + page) return
      scrollTo(middle ? top - (page - ROW_H) / 2 : top < scrollEl.scrollTop ? top : top + ROW_H - page)
    }
    const reveal = () => {
      const f = found.current
      const r = f && f.list === current?.name ? items.findIndex((i) => i.symbol === f.symbol) : -1
      if (r < 0) return
      markRow = r
      if (f!.at === undefined) {
        f!.at = performance.now()
        show(placeOfRow[r], true)
      }
      markAt = f!.at
      fullDirty = true
      schedule()
    }

    /** The gap the dragged row would go into: above place 0 … below the last. */
    const gapAt = (clientY: number) => {
      const y = clientY - canvas.getBoundingClientRect().top - HEADER_H + scrollTop
      return Math.min(n, Math.max(0, Math.round(y / ROW_H)))
    }
    /** Held near the top or the bottom, the list scrolls on. */
    const followDrag = () => {
      const now = performance.now()
      const dt = Math.min(32, now - scrolledAt)
      scrolledAt = now
      fullDirty = true
      const y = drag!.clientY - canvas.getBoundingClientRect().top
      const over = y < HEADER_H + ROW_H ? y - HEADER_H - ROW_H : y > height - ROW_H ? y - height + ROW_H : 0
      if (!over) return
      const was = scrollEl.scrollTop
      scrollTo(was + Math.sign(over) * Math.max(1, Math.min(1, Math.abs(over) / (ROW_H * 2)) * dt * 0.7))
      if (scrollEl.scrollTop !== was) schedule()
    }
    const drawDrag = () => {
      const { r, clientY, from } = drag!
      const gap = gapAt(clientY)
      const y0 = HEADER_H - scrollTop
      // its own place, pale
      ctx.fillStyle = theme.panel
      ctx.globalAlpha = 0.6
      ctx.fillRect(0, y0 + r * ROW_H, width, ROW_H - 1)
      ctx.globalAlpha = 1
      const y = Math.min(height - ROW_H, Math.max(HEADER_H, clientY - canvas.getBoundingClientRect().top - from))
      ctx.save()
      ctx.shadowColor = 'rgba(0,0,0,0.45)'
      ctx.shadowBlur = 10 * dpr
      ctx.shadowOffsetY = 2 * dpr
      ctx.fillStyle = theme.panel
      ctx.fillRect(0, y, width, ROW_H)
      ctx.restore()
      drawRow(r, y, true)
      ctx.fillStyle = theme.lineStrong
      ctx.fillRect(0, y, width, 1)
      ctx.fillRect(0, y + ROW_H - 1, width, 1)
      if (gap === r || gap === r + 1) return
      ctx.fillStyle = theme.accent
      ctx.fillRect(0, Math.min(height - 2, Math.max(HEADER_H, y0 + gap * ROW_H - 1)), width, 2)
    }

    const paintOnce = () => {
      if (destroyed || width <= 0 || height <= 0) return
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      const bodyH = Math.max(0, height - HEADER_H)
      const firstRow = Math.max(0, Math.floor(scrollTop / ROW_H))
      const lastRow = Math.min(n - 1, Math.ceil((scrollTop + bodyH) / ROW_H))

      if (fullDirty) {
        fullDirty = false
        dirtyRows.clear()
        drawnBg.fill(-1)
        ctx.fillStyle = theme.panel
        ctx.fillRect(0, HEADER_H, width, bodyH)
        ctx.save()
        ctx.beginPath()
        ctx.rect(0, HEADER_H, width, bodyH)
        ctx.clip()
        for (let p = firstRow; p <= lastRow; p++) {
          drawRow(order[p], HEADER_H + p * ROW_H - scrollTop, true)
        }
        if (drag?.on) drawDrag()
        ctx.restore()
        drawHeader()
        return
      }

      if (!dirtyRows.size) return
      ctx.save()
      ctx.beginPath()
      ctx.rect(0, HEADER_H, width, bodyH)
      ctx.clip()
      for (const r of dirtyRows) {
        const p = placeOfRow[r]
        if (p < firstRow || p > lastRow) continue
        drawRow(r, HEADER_H + p * ROW_H - scrollTop, false)
      }
      ctx.restore()
      dirtyRows.clear()
    }

    const resize = () => {
      clipToBox(scrollEl, canvas)
      const w = Math.max(1, scrollEl.clientWidth)
      const h = Math.max(1, scrollEl.clientHeight)
      const ratio = window.devicePixelRatio || 1
      if (w === width && h === height && ratio === dpr) return
      dpr = ratio
      width = w
      height = h
      atlas = tryGetNumericAtlas(dpr, theme)
      canvas.width = Math.round(width * dpr)
      canvas.height = Math.round(height * dpr)
      canvas.style.width = `${width}px`
      canvas.style.height = `${height}px`
      ctx.font = theme.font
      digitW = ctx.measureText('0').width
      ctx.font = theme.fontBold
      symW = items.map((i) => ctx.measureText(nameOfSymbol(i.symbol)).width)
      relayout()
      // Setting the size cleared the canvas: draw now, not a frame later, so resizing never blinks.
      if (raf) cancelAnimationFrame(raf)
      paint()
    }

    redrawRef.current = () => {
      fullDirty = true
      schedule()
    }

    relayoutRef.current = () => {
      if (!width) return
      relayout()
      schedule()
    }

    // Seed initial values & subscribe directly to each row's quote symbol.
    const unsubs: (() => void)[] = []
    for (let r = 0; r < n; r++) {
      const sym = items[r].streamerSymbol
      const onTick = (q: Quote | undefined) => {
        const now = performance.now()
        const isSeeded = seeded[r] === 1
        const { last } = pricesOf(q)
        const base = r * 3
        updateFlash(base, last, isSeeded, now)
        updateFlash(base + 1, q?.bid, isSeeded, now)
        updateFlash(base + 2, q?.ask, isSeeded, now)
        seeded[r] = 1
        const bodyH = Math.max(0, height - HEADER_H)
        const firstRow = Math.max(0, Math.floor(scrollTop / ROW_H))
        const lastRow = Math.min(n - 1, Math.ceil((scrollTop + bodyH) / ROW_H))
        if (placeOfRow[r] >= firstRow && placeOfRow[r] <= lastRow) {
          dirtyRows.add(r)
          schedule()
        }
      }
      onTick(getQuote(sym))
      unsubs.push(subscribeQuote(sym, onTick))
    }
    const offFlush = onQuoteFlush(sweepExpired)

    const onScroll = () => {
      scrollTop = scrollEl.scrollTop
      fullDirty = true
      schedule()
    }

    const rowAt = (clientY: number) => {
      const rect = canvas.getBoundingClientRect()
      const y = clientY - rect.top
      if (y < HEADER_H) return -1
      return order[Math.floor((y - HEADER_H + scrollTop) / ROW_H)] ?? -1
    }
    const colAt = (e: MouseEvent) => {
      const x = e.clientX - canvas.getBoundingClientRect().left
      return cols.find((c) => x < c.x + c.w)?.id
    }
    /** The heading under the pointer, of a column to sort by. */
    const headAt = (e: MouseEvent): WatchSort['by'] | undefined => {
      if (e.clientY - canvas.getBoundingClientRect().top >= HEADER_H) return
      const id = colAt(e)
      return id === 'act' ? undefined : id
    }

    const onMove = (e: MouseEvent) => {
      sortedAt = -Infinity
      if (drag?.on) return
      const r = rowAt(e.clientY)
      const overAct = r >= 0 && colAt(e) === 'act'
      const head = headAt(e) ?? ''
      if (head !== over.current) {
        over.current = head
        tip()
        fullDirty = true
        canvas.style.cursor = r >= 0 || head ? 'pointer' : ''
        schedule()
      }
      if (r !== hoverRow || overAct !== hoverRemove) {
        if (hoverRow >= 0) dirtyRows.add(hoverRow)
        hoverRow = r
        hoverRemove = overAct
        if (hoverRow >= 0) dirtyRows.add(hoverRow)
        canvas.style.cursor = r >= 0 || head ? 'pointer' : ''
        schedule()
      }
    }

    const onLeave = () => {
      if (over.current) {
        over.current = ''
        fullDirty = true
        canvas.style.cursor = ''
        schedule()
      }
      if (hoverRow >= 0) {
        dirtyRows.add(hoverRow)
        hoverRow = -1
        hoverRemove = false
        canvas.style.cursor = ''
        schedule()
      }
    }

    const pick = (e: MouseEvent) => {
      if (drag?.on || drag?.dead || scrollTop !== scrollEl.scrollTop) return
      const head = headAt(e)
      if (head) return { key: `sort by ${head}`, act: () => act.current.sortByColumn(head) }
      const r = rowAt(e.clientY)
      if (r < 0) return
      const item = items[r]
      const remove = colAt(e) === 'act'
      const was = removed.current
      if (remove && performance.now() - was.at < TWICE_MS && Math.abs(e.clientX - was.x) + Math.abs(e.clientY - was.y) < 4) return
      return {
        key: JSON.stringify([item.symbol, item.instrumentType, remove]),
        act: () => {
          if (!remove) return pickRow(item)
          removed.current = { at: performance.now(), x: e.clientX, y: e.clientY }
          act.current.remove(item)
        }
      }
    }

    /** the picked symbol's row, or without one the first that is all in view */
    const keyRow = () => {
      const picked = items.findIndex((i) => i.symbol === selectedSymRef.current)
      return picked < 0 ? order[Math.min(n - 1, Math.ceil(scrollEl.scrollTop / ROW_H))] : picked
    }
    menuPlace(scrollEl, canvas, (pointer) => {
      const r = keyRow()
      if (pointer && items[r].symbol !== selectedSymRef.current) return
      show(placeOfRow[r])
      const box = canvas.getBoundingClientRect()
      return { x: box.left + PAD_X, y: box.top + HEADER_H + (placeOfRow[r] + 0.5) * ROW_H - scrollEl.scrollTop }
    })
    const onContextMenu = (e: MouseEvent) => {
      if (atMenuPlace()) return menuRef.current(e, items[keyRow()])
      onMove(e)
      const r = rowAt(e.clientY)
      if (r >= 0) menuRef.current(e, items[r])
      else if (e.clientY < canvas.getBoundingClientRect().top + HEADER_H) menuRef.current(e, undefined, colAt(e))
    }

    // A click on a heading selects the panel, not its rows.
    const onDown = (e: MouseEvent) => {
      if (!headAt(e)) return
      e.preventDefault()
      if (!scrollEl.contains(document.activeElement)) panelRef.current!.focus({ preventScroll: true })
    }
    const grab = (e: PointerEvent) => {
      if (e.button !== 0 || !e.isPrimary || e.ctrlKey) return
      const r = rowAt(e.clientY)
      if (r < 0 || colAt(e) === 'act') return
      const top = canvas.getBoundingClientRect().top + HEADER_H + placeOfRow[r] * ROW_H - scrollTop
      drag = { id: e.pointerId, r, y: e.clientY, clientY: e.clientY, from: e.clientY - top, on: false, dead: false }
    }
    const pull = (e: PointerEvent) => {
      if (!drag || e.pointerId !== drag.id || drag.dead) return
      drag.clientY = e.clientY
      if (!drag.on) {
        if (Math.abs(e.clientY - drag.y) < DRAG_PX) return
        const why = act.current.locked
        if (sort || why) {
          // Within its row it is still a click.
          if (rowAt(e.clientY) === drag.r) return
          drag.dead = true
          if (why) act.current.setErr(why)
          else act.current.sorted()
          return
        }
        drag.on = true
        scrolledAt = performance.now()
        onLeave()
        canvas.setPointerCapture(drag.id)
        canvas.style.cursor = 'grabbing'
      }
      schedule()
    }
    /** The row goes back to where it was. */
    const letGo = () => {
      if (!drag?.on) return
      drag.on = false
      drag.dead = true
      canvas.style.cursor = ''
      fullDirty = true
      schedule()
    }
    const drop = (e: PointerEvent) => {
      if (e.pointerId !== drag?.id) return
      const { r, on } = drag
      letGo()
      drag = null
      if (!on) return
      const gap = gapAt(e.clientY)
      const move = moveTo(current!.name, items, r, gap)
      if (!move) return onMove(e)
      // Drawn there at once; the list itself follows, or the row goes back.
      const next = own.filter((x) => x !== r)
      next.splice(gap > r ? gap - 1 : gap, 0, r)
      setOrder(next)
      onMove(e)
      void act.current.move(move).then((ok) => {
        if (ok || destroyed) return
        setOrder(own)
        schedule()
      })
    }
    const abandon = () => {
      letGo()
      drag = null
    }
    const onEscape = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || !drag?.on) return
      e.preventDefault()
      e.stopPropagation()
      letGo()
    }

    grid.current = { rows: () => drawn.current.rows, show, reveal }
    const resort = () => {
      if (!height || document.hidden) return
      const now = performance.now()
      const next = sorted()
      const same = next.every((r, p) => r === order[p])
      const used = inUse(scrollEl)
      if (used) sortedAt = -Infinity
      const waits = used || now - sortedAt < (missing && now - began < FILL_MS ? 0 : RESORT_MS)
      if (isLate !== (used && !same)) {
        setLate((isLate = !isLate))
        tip()
        fullDirty = true
        schedule()
      }
      if (same || waits) return
      setOrder(next)
      sortedAt = now
      // a symbol just added moves on once its price is there
      if (markRow >= 0) show(placeOfRow[markRow], true)
      schedule()
    }
    const sorter = sort && setInterval(resort, 400)

    // Expose read-only inspection handle for tests/startup probe (mirrors Chart's __engine).
    ;(canvas as unknown as Record<string, unknown>).__grid = {
      rowCount: () => n,
      columns: () => cols.map((c) => ({ ...c })),
      getRow: (symOrIdx: string | number) => {
        const idx = typeof symOrIdx === 'number' ? (order[symOrIdx] ?? -1) : items.findIndex((i) => i.symbol === symOrIdx)
        if (idx < 0 || idx >= n) return null
        const item = items[idx]
        const q = getQuote(item.streamerSymbol)
        return { symbol: item.symbol, last: fmtPrice(pricesOf(q).last), bid: fmtPrice(q?.bid), ask: fmtPrice(q?.ask) }
      }
    }

    scrollEl.addEventListener('scroll', onScroll, { passive: true })
    canvas.addEventListener('mousemove', onMove)
    canvas.addEventListener('mouseleave', onLeave)
    canvas.addEventListener('contextmenu', onContextMenu)
    const unbind = bindCanvasPress(canvas, pick, onLeave)
    // After the press: it still has to know that this was a drag.
    canvas.addEventListener('mousedown', onDown)
    canvas.addEventListener('pointerdown', grab)
    window.addEventListener('pointermove', pull, true)
    window.addEventListener('pointerup', drop, true)
    window.addEventListener('pointercancel', abandon, true)
    window.addEventListener('blur', abandon)
    window.addEventListener('keydown', onEscape, true)
    const ro = new ResizeObserver(resize)
    ro.observe(scrollEl)
    const offDensity = onDensity(resize)
    resize()
    reveal()

    return () => {
      destroyed = true
      grid.current = null
      clearInterval(sorter)
      clearTimeout(markTimer)
      canvas.style.cursor = ''
      canvas.removeEventListener('mousedown', onDown)
      canvas.removeEventListener('pointerdown', grab)
      window.removeEventListener('pointermove', pull, true)
      window.removeEventListener('pointerup', drop, true)
      window.removeEventListener('pointercancel', abandon, true)
      window.removeEventListener('blur', abandon)
      window.removeEventListener('keydown', onEscape, true)
      if (raf) cancelAnimationFrame(raf)
      if (flashTimer !== null) clearTimeout(flashTimer)
      offFlush()
      for (const u of unsubs) u()
      scrollEl.removeEventListener('scroll', onScroll)
      canvas.removeEventListener('mousemove', onMove)
      canvas.removeEventListener('mouseleave', onLeave)
      canvas.removeEventListener('contextmenu', onContextMenu)
      unbind()
      ro.disconnect()
      offDensity()
    }
  }, [items, params.link, current?.name, look, sortKey])

  return (
    <div className="panel wl" ref={panelRef} tabIndex={-1}>
      <Toolbar>
        <LinkPicker value={params.link} onChange={(link) => update({ link })} />
        {!form ? (
          <select
            aria-label="Watchlist"
            value={current?.name ?? ''}
            // By place, not by value: a list can have any name.
            onChange={(e) => {
              if (e.target.selectedIndex === e.target.options.length - 1) return openForm()
              // Save before the new rows can shrink the scroll range.
              savePlace()
              update({ list: e.target.value })
            }}
          >
            {!lists.length && <option value="">No lists</option>}
            {lists.map((l) => (
              <option key={l.name} value={l.name}>
                {l.name}
              </option>
            ))}
            <option value="__new" disabled={!!locked}>
              New list…
            </option>
          </select>
        ) : (
          <form
            className="new-list"
            onSubmit={(e) => {
              e.preventDefault()
              void saveForm()
            }}
          >
            <input
              autoFocus
              aria-label={form.from === undefined ? 'New list name' : 'List name'}
              onFocus={(e) => e.target.select()}
              placeholder="List name"
              maxLength={NAME_MAX}
              spellCheck={false}
              className={err ? 'error' : ''}
              value={form.name}
              onChange={(e) => {
                setForm({ ...form, name: e.target.value })
                setErr(null)
              }}
              onKeyDown={(e) => e.key === 'Escape' && closeForm()}
            />
            <button type="submit">{form.from === undefined ? 'Create' : 'Rename'}</button>
            <button type="button" className="ghost" onClick={closeForm}>
              Cancel
            </button>
          </form>
        )}
        <SymbolInput keepAll onResolve={add} placeholder="Add symbol" />
        <span className="spacer" />
        <span className="wl-lists">
          <AlertOn on={linked && items.some((i) => i.symbol === linked.symbol) ? linked : undefined} />
          <ColumnPicker icon groups={COLUMN_GROUPS} chosen={columns} visible={items.length ? visible : columns} onChange={watchlistColumns.set} />
          <button className="icon" aria-label="Import" disabled={importing || !!locked} onClick={() => void importRemote()} title={locked ?? 'Import your tastytrade watchlists'}>
            <Icon name="import" />
          </button>
          {current && (
            <button className="icon" aria-label="Rename this list" disabled={!!locked} onClick={() => openForm(current.name)} title={locked ?? 'Rename this list'}>
              <Icon name="pencil" />
            </button>
          )}
          {current && (
            <button className="icon" aria-label="Delete this list" disabled={!!locked} onClick={() => void deleteList()} title={locked ?? 'Delete this list'}>
              <Icon name="trash" />
            </button>
          )}
        </span>
      </Toolbar>
      {err && (
        <div className="error-box" role="alert">
          {err}
        </div>
      )}
      {problem && (
        <div className="warn-box" role="status">
          {problem}
        </div>
      )}
      {note && (
        <div className="panel-note" role="status">
          {note}
        </div>
      )}
      {!current?.items.length ? (
        <Empty>Type a symbol above: AAPL, /ES, /CL, SPY…</Empty>
      ) : (
        <div className="scroll grid-scroll" ref={scrollRef} tabIndex={0} aria-label="Watchlist rows: up and down pick the next one, with Option they move it" onKeyDown={onKey}>
          <div className="grid-sticky">
            <canvas className="grid-canvas" ref={canvasRef} aria-label="Watchlist" />
            {/* for the keyboard: the pointer clicks what is drawn */}
            {heads.map(({ id, x, w }) => {
              const by = id as WatchSort['by']
              const dir = sort?.by === by && (by === 'sym' ? (sort.dir === 'asc' ? ', A to Z' : ', Z to A') : sort.dir === 'desc' ? ', largest first' : ', smallest first')
              return <button key={id} className="wl-head" style={{ left: x, width: w, height: getGridTheme().head }} aria-label={`Sort by ${nameOfColumn(id)}${dir || ''}`} title={dir && late ? LATE : undefined} aria-pressed={!!dir} onClick={() => sortByColumn(by)} />
            })}
          </div>
          <div className="grid-spacer" style={{ height: getGridTheme().head + items.length * getGridTheme().row }} />
        </div>
      )}
      <div className="wl-pill" aria-live="polite" onPointerEnter={() => setPillHeld(true)} onPointerLeave={() => setPillHeld(false)}>
        {gone ? (
          <span>
            {`${symbolOf(gone)} removed`}
            <button
              onClick={() => {
                setPillHeld(false)
                ;(scrollRef.current ?? panelRef.current)?.focus({ preventScroll: true })
                void go('undo', gone)
              }}
            >
              Undo
            </button>
          </span>
        ) : (
          pill === 'sorted' &&
          sort && (
            <span>
              {`Sorted by ${nameOfColumn(sort.by)}`}
              <button
                onClick={() => {
                  setPillHeld(false)
                  sortBy(undefined)
                }}
              >
                Own order
              </button>
            </span>
          )
        )}
      </div>
    </div>
  )
}

const symbolOf = ({ undo }: Step) => (undo.op === 'add' ? nameOfSymbol(undo.item.symbol) : '')

/** What a cell says. */
function watchText(id: 'sym' | WatchlistColumnId, symbol: string, q: Quote | undefined): string {
  switch (id) {
    case 'sym':
      return nameOfSymbol(symbol)
    case 'last':
      return fmtPrice(pricesOf(q).last)
    case 'chg':
      return fmtSigned(pricesOf(q).chg)
    case 'pct':
      return fmtPct(pricesOf(q).pct)
    case 'bid':
    case 'ask':
      return fmtPrice(q?.[id])
    case 'vol':
      return fmtInt(q?.volume)
    case 'high':
    case 'low':
      return q?.[id]?.toFixed(2) ?? '—'
  }
}

function toItem(i: Instrument): WatchItem {
  return { symbol: i.symbol, instrumentType: i.instrumentType, streamerSymbol: i.streamerSymbol }
}

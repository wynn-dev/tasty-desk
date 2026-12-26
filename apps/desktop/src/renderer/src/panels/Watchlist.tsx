import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { Instrument, Quote, WatchItem } from '@shared/types'
import { nameOfSymbol } from '@shared/symbols'
import { mergeImported, newListError, renamedTo, type WatchlistEdit } from '@shared/watchlists'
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
import { fmtInt, fmtPct, fmtPrice, fmtSigned } from '../format'
import { useLook } from '../look'
import { setLinked, useLinked, useWatchlists, watchlistsBox } from '../store/app'
import { watchlistColumns } from '../store/columns'
import { getQuote, onQuoteFlush, subscribeQuote, useQuoteSubscriptions } from '../store/quotes'
import { copyItems, rowsText } from '../tableText'
import type { BaseParams, PanelProps } from './types'
import { layoutCols, WATCHLIST_COLUMNS, type ColSpec, type TextWidths, type WatchlistColumnId } from './watchlistLayout'

const COLUMN_GROUPS = [{ columns: WATCHLIST_COLUMNS }]

export interface WatchlistParams extends BaseParams {
  list?: string
}

export function Watchlist({ params, update, setTitle }: PanelProps<WatchlistParams>) {
  const linked = useLinked(params.link)
  const look = useLook()
  const columns = watchlistColumns.use()
  /** the ones that have room */
  const [visible, setVisible] = useState<WatchlistColumnId[]>([])
  const { lists, locked, problem } = useWatchlists()
  const current = lists.find((l) => l.name === params.list) ?? lists[0]
  const items = current?.items ?? []
  const [err, setErr] = useState<string | null>(null)
  const [note, setNote] = useState<string | null>(null)
  const [importing, setImporting] = useState(false)
  /** name being typed for a new list; null = not adding one */
  const [newName, setNewName] = useState<string | null>(null)

  const scrollRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)

  const allSyms = useMemo(() => items.map((i) => i.streamerSymbol), [items])
  useQuoteSubscriptions(allSyms)

  useEffect(() => setTitle(current ? `Watchlist · ${current.name}` : 'Watchlist'), [current?.name, setTitle])

  // The panel follows its list when it is renamed, on any device. Deleted, it shows the first one.
  const before = useRef(lists)
  useEffect(() => {
    const was = before.current
    before.current = lists
    const name = params.list
    if (!name || lists.some((l) => l.name === name) || !was.some((l) => l.name === name)) return
    const list = renamedTo(was, lists, name)
    if (list) update({ list })
    else setNote(`“${name}” was deleted.`)
  }, [lists])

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
  const removeSymbol = (item: WatchItem, list = current?.name) => list !== undefined && void edit({ op: 'remove', list, symbol: item.symbol })
  const add = (inst: Instrument) => void edit({ op: 'add', list: current?.name ?? 'Main', item: toItem(inst) })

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

  const closeNewList = () => {
    setNewName(null)
    setErr(null)
  }

  const createList = async () => {
    const name = (newName ?? '').trim()
    const bad = newListError(lists, name)
    if (bad) return setErr(bad)
    if (!(await edit({ op: 'create', list: name }))) return
    update({ list: name })
    closeNewList()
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

  const shown = useRef({ list: current?.name, items, visible, removeSymbol })
  shown.current = { list: current?.name, items, visible, removeSymbol }
  /** a row as it is drawn, for what is copied */
  const cells = (item: WatchItem) => ['sym' as const, ...shown.current.visible].map((id) => watchText(id, item.symbol, getQuote(item.streamerSymbol)))
  const table = () => [['Symbol', ...WATCHLIST_COLUMNS.filter((c) => shown.current.visible.includes(c.id)).map((c) => c.name)], ...shown.current.items.map(cells)]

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
          { label: `Remove from ${list}`, disabled: now.locked, act: () => shown.current.removeSymbol(item, list) },
          'line',
          copyItem(symbol),
          ...copyItems(() => cells(item), table).map((i) => ({ ...i, disabled: elsewhere }))
        ]
      }
    })
  }
  const menuRef = useRef(onMenu)
  menuRef.current = onMenu

  /** ↑ and ↓ pick the row above or below the picked one, as a click on it would; from no row, the first or the last. Without a link they only mark it, for its menu and ⌘C. */
  const onKey = (e: React.KeyboardEvent) => {
    if (e.metaKey && e.key === 'c' && !e.altKey && !e.ctrlKey && !e.shiftKey) {
      const picked = items.find((i) => i.symbol === selectedSymRef.current)
      if (picked) tasty.copyText(rowsText([cells(picked)]))
      return
    }
    if ((e.key !== 'ArrowUp' && e.key !== 'ArrowDown') || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return
    if (!items.length) return
    e.preventDefault()
    const down = e.key === 'ArrowDown'
    const at = items.findIndex((i) => i.symbol === selectedSymRef.current)
    const r = at < 0 ? (down ? 0 : items.length - 1) : Math.min(items.length - 1, Math.max(0, at + (down ? 1 : -1)))
    showRow(r)
    if (r === at) return
    if (params.link !== 'none') return pickRow(items[r])
    selectedSymRef.current = items[r].symbol
    redrawRef.current()
  }
  /** The whole row comes into view, below the heading. */
  const showRow = (r: number) => {
    const box = scrollRef.current!
    const { row: ROW_H, head: HEADER_H } = getGridTheme()
    const top = r * ROW_H
    box.scrollTop = Math.min(top, Math.max(box.scrollTop, top + HEADER_H + ROW_H - box.clientHeight))
  }
  const pickRow = ({ symbol, instrumentType, streamerSymbol }: WatchItem) => setLinked(params.link, { symbol, instrumentType, streamerSymbol })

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
    let fullDirty = true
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
      cols = layoutCols(width, text, PAD_X, columnsRef.current)
      const ids = cols.map((c) => c.id).filter((id) => id !== 'sym' && id !== 'act')
      setVisible((was) => (was.join() === ids.join() ? was : ids))
      fullDirty = true
    }

    /** The symbol as it fits its column. */
    const fitSymbol = (r: number, w: number) => {
      const s = items[r].symbol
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
        ctx.fillText(headText(theme, c.label), tx, midY)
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
      const full = forceFull || drawnBg[r] !== bgMode
      drawnBg[r] = bgMode

      const ground = isSelected ? theme.selected : (r & 1 && theme.zebra) || theme.panel
      if (full) {
        ctx.fillStyle = ground
        ctx.fillRect(0, y, width, ROW_H)
        if (isHover && !isSelected) {
          ctx.fillStyle = theme.hover
          ctx.fillRect(0, y, width, ROW_H)
        }
      }

      const { chg } = moveOf(q)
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
    }

    const paint = () => {
      raf = 0
      paintOnce()
      if (!outgrown) return
      relayout()
      paintOnce()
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
        for (let r = firstRow; r <= lastRow; r++) {
          drawRow(r, HEADER_H + r * ROW_H - scrollTop, true)
        }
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
        if (r < firstRow || r > lastRow) continue
        drawRow(r, HEADER_H + r * ROW_H - scrollTop, false)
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
      symW = items.map((i) => ctx.measureText(i.symbol).width)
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
        const last = q?.last ?? (q?.bid !== undefined && q?.ask !== undefined ? (q.bid + q.ask) / 2 : undefined)
        const base = r * 3
        updateFlash(base, last, isSeeded, now)
        updateFlash(base + 1, q?.bid, isSeeded, now)
        updateFlash(base + 2, q?.ask, isSeeded, now)
        seeded[r] = 1
        const bodyH = Math.max(0, height - HEADER_H)
        const firstRow = Math.max(0, Math.floor(scrollTop / ROW_H))
        const lastRow = Math.min(n - 1, Math.ceil((scrollTop + bodyH) / ROW_H))
        if (r >= firstRow && r <= lastRow) {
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
      const r = Math.floor((y - HEADER_H + scrollTop) / ROW_H)
      return r >= 0 && r < n ? r : -1
    }

    const onMove = (e: MouseEvent) => {
      const rect = canvas.getBoundingClientRect()
      const x = e.clientX - rect.left
      const r = rowAt(e.clientY)
      const actCol = cols[cols.length - 1]
      const overAct = r >= 0 && actCol ? x >= actCol.x : false
      if (r !== hoverRow || overAct !== hoverRemove) {
        if (hoverRow >= 0) dirtyRows.add(hoverRow)
        hoverRow = r
        hoverRemove = overAct
        if (hoverRow >= 0) dirtyRows.add(hoverRow)
        canvas.style.cursor = r >= 0 ? 'pointer' : ''
        schedule()
      }
    }

    const onLeave = () => {
      if (hoverRow >= 0) {
        dirtyRows.add(hoverRow)
        hoverRow = -1
        hoverRemove = false
        canvas.style.cursor = ''
        schedule()
      }
    }

    const pick = (e: MouseEvent) => {
      if (scrollTop !== scrollEl.scrollTop) return
      const r = rowAt(e.clientY)
      if (r < 0) return
      const rect = canvas.getBoundingClientRect()
      const x = e.clientX - rect.left
      const actCol = cols[cols.length - 1]
      const item = items[r]
      const remove = actCol && x >= actCol.x
      return {
        key: JSON.stringify([item.symbol, item.instrumentType, remove]),
        act: () => {
          if (remove) removeSymbol(item)
          else pickRow(item)
        }
      }
    }

    /** the picked symbol's row, or without one the first that is all in view */
    const keyRow = () => {
      const picked = items.findIndex((i) => i.symbol === selectedSymRef.current)
      return picked < 0 ? Math.min(n - 1, Math.ceil(scrollEl.scrollTop / ROW_H)) : picked
    }
    menuPlace(scrollEl, canvas, (pointer) => {
      const r = keyRow()
      if (pointer && items[r].symbol !== selectedSymRef.current) return
      showRow(r)
      const box = canvas.getBoundingClientRect()
      return { x: box.left + PAD_X, y: box.top + HEADER_H + (r + 0.5) * ROW_H - scrollEl.scrollTop }
    })
    const onContextMenu = (e: MouseEvent) => {
      if (atMenuPlace()) return menuRef.current(e, items[keyRow()])
      onMove(e)
      const box = canvas.getBoundingClientRect()
      const r = rowAt(e.clientY)
      if (r >= 0) menuRef.current(e, items[r])
      else if (e.clientY < box.top + HEADER_H) menuRef.current(e, undefined, cols.find((c) => e.clientX - box.left < c.x + c.w)?.id)
    }

    // Expose read-only inspection handle for tests/startup probe (mirrors Chart's __engine).
    ;(canvas as unknown as Record<string, unknown>).__grid = {
      rowCount: () => n,
      columns: () => cols.map((c) => ({ ...c })),
      getRow: (symOrIdx: string | number) => {
        const idx = typeof symOrIdx === 'number' ? symOrIdx : items.findIndex((i) => i.symbol === symOrIdx)
        if (idx < 0 || idx >= n) return null
        const item = items[idx]
        const q = getQuote(item.streamerSymbol)
        const last = q?.last ?? (q?.bid !== undefined && q?.ask !== undefined ? (q.bid + q.ask) / 2 : undefined)
        return { symbol: item.symbol, last: fmtPrice(last), bid: fmtPrice(q?.bid), ask: fmtPrice(q?.ask) }
      }
    }

    scrollEl.addEventListener('scroll', onScroll, { passive: true })
    canvas.addEventListener('mousemove', onMove)
    canvas.addEventListener('mouseleave', onLeave)
    canvas.addEventListener('contextmenu', onContextMenu)
    const unbind = bindCanvasPress(canvas, pick, onLeave)
    const ro = new ResizeObserver(resize)
    ro.observe(scrollEl)
    const offDensity = onDensity(resize)
    resize()

    return () => {
      destroyed = true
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
  }, [items, params.link, current?.name, look])

  return (
    <div className="panel wl">
      <Toolbar>
        <LinkPicker value={params.link} onChange={(link) => update({ link })} />
        {newName === null ? (
          <select
            aria-label="Watchlist"
            value={current?.name ?? ''}
            // By place, not by value: a list can have any name.
            onChange={(e) => (e.target.selectedIndex === e.target.options.length - 1 ? (setErr(null), setNote(null), setNewName('')) : update({ list: e.target.value }))}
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
              void createList()
            }}
          >
            <input
              autoFocus
              aria-label="New list name"
              placeholder="List name"
              maxLength={60}
              spellCheck={false}
              className={err ? 'error' : ''}
              value={newName}
              onChange={(e) => {
                setNewName(e.target.value)
                setErr(null)
              }}
              onKeyDown={(e) => e.key === 'Escape' && closeNewList()}
            />
            <button type="submit">Create</button>
            <button type="button" className="ghost" onClick={closeNewList}>
              Cancel
            </button>
          </form>
        )}
        <SymbolInput keepAll onResolve={add} placeholder="Add symbol" />
        <span className="spacer" />
        <span className="wl-lists">
          <AlertOn on={linked && items.some((i) => i.symbol === linked.symbol) ? linked : undefined} />
          <ColumnPicker groups={COLUMN_GROUPS} chosen={columns} visible={items.length ? visible : columns} onChange={watchlistColumns.set} />
          <button disabled={importing || !!locked} onClick={() => void importRemote()} title={locked ?? 'Import your tastytrade watchlists'}>
            Import
          </button>
          {current && (
            <button className="icon" disabled={!!locked} onClick={() => void deleteList()} title={locked ?? 'Delete this list'}>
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
        <div className="scroll grid-scroll" ref={scrollRef} tabIndex={0} aria-label="Watchlist rows: up and down pick the next one" onKeyDown={onKey}>
          <div className="grid-sticky">
            <canvas className="grid-canvas" ref={canvasRef} aria-label="Watchlist" />
          </div>
          <div className="grid-spacer" style={{ height: getGridTheme().head + items.length * getGridTheme().row }} />
        </div>
      )}
    </div>
  )
}

/** The last price, or the middle without one, and how far it is from the close before. */
function moveOf(q: Quote | undefined) {
  const ref = q?.prevClose
  const last = q?.last ?? (q?.bid !== undefined && q?.ask !== undefined ? (q.bid + q.ask) / 2 : undefined)
  const chg = last !== undefined && ref ? last - ref : q?.change
  return { last, chg, pct: chg !== undefined && ref ? chg / ref : undefined }
}

/** What a cell says. */
function watchText(id: 'sym' | WatchlistColumnId, symbol: string, q: Quote | undefined): string {
  switch (id) {
    case 'sym':
      return symbol
    case 'last':
      return fmtPrice(moveOf(q).last)
    case 'chg':
      return fmtSigned(moveOf(q).chg)
    case 'pct':
      return fmtPct(moveOf(q).pct)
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

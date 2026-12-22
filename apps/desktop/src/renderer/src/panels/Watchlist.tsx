import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { Instrument, Quote, WatchItem, Watchlist as WL } from '@shared/types'
import { tasty } from '../api'
import {
  COLOR_DOWN,
  COLOR_MUTED,
  COLOR_TEXT,
  COLOR_UP,
  drawNumericRight,
  getGridTheme,
  GRID_FLASH_MS,
  snapH,
  tryGetNumericAtlas,
  type NumericAtlas
} from '../components/canvasGrid'
import { cleanError, Empty, Icon, LinkPicker, SymbolInput, Toolbar } from '../components/common'
import { fmtInt, fmtPct, fmtPrice, fmtSigned } from '../format'
import { setLinked, settingsBox, useLinked, useSettings } from '../store/app'
import { getQuote, onQuoteFlush, subscribeQuote, useQuoteSubscriptions } from '../store/quotes'
import type { BaseParams, PanelProps } from './types'

const ROW_H = 22
const HEADER_H = 24
const PAD_X = 6

export interface WatchlistParams extends BaseParams {
  list?: string
}

interface ColSpec {
  id: 'sym' | 'last' | 'chg' | 'pct' | 'bid' | 'ask' | 'vol' | 'high' | 'low' | 'act'
  label: string
  align: 'left' | 'right'
  x: number
  w: number
}

function layoutCols(width: number): ColSpec[] {
  const showHiLo = width > 640
  const showVol = width > 520
  const actW = 24
  const weights: { id: ColSpec['id']; label: string; align: 'left' | 'right'; wt: number }[] = [
    { id: 'sym', label: 'SYMBOL', align: 'left', wt: 1.25 },
    { id: 'last', label: 'LAST', align: 'right', wt: 1.05 },
    { id: 'chg', label: 'CHG', align: 'right', wt: 0.95 },
    { id: 'pct', label: '%', align: 'right', wt: 0.95 },
    { id: 'bid', label: 'BID', align: 'right', wt: 1.05 },
    { id: 'ask', label: 'ASK', align: 'right', wt: 1.05 }
  ]
  if (showVol) weights.push({ id: 'vol', label: 'VOL', align: 'right', wt: 1.0 })
  if (showHiLo) {
    weights.push({ id: 'high', label: 'HIGH', align: 'right', wt: 1.0 })
    weights.push({ id: 'low', label: 'LOW', align: 'right', wt: 1.0 })
  }
  const avail = Math.max(100, width - actW)
  const totalWt = weights.reduce((a, b) => a + b.wt, 0)
  const cols: ColSpec[] = []
  let x = 0
  for (const c of weights) {
    const w = Math.round((c.wt / totalWt) * avail)
    cols.push({ id: c.id, label: c.label, align: c.align, x, w })
    x += w
  }
  cols.push({ id: 'act', label: '', align: 'right', x, w: Math.max(actW, width - x) })
  return cols
}

export function Watchlist({ params, update, setTitle }: PanelProps<WatchlistParams>) {
  const settings = useSettings()
  const linked = useLinked(params.link)
  const lists = settings?.watchlists ?? []
  const current = lists.find((l) => l.name === params.list) ?? lists[0]
  const items = current?.items ?? []
  const [err, setErr] = useState<string | null>(null)

  const scrollRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)

  const allSyms = useMemo(() => items.map((i) => i.streamerSymbol), [items])
  useQuoteSubscriptions(allSyms)

  useEffect(() => setTitle(current ? `Watchlist · ${current.name}` : 'Watchlist'), [current?.name, setTitle])

  const save = useCallback((next: WL[]) => void tasty.updateSettings({ watchlists: next }), [])
  const mutateRef = useRef<(fn: (items: WatchItem[]) => WatchItem[]) => void>(() => {})
  mutateRef.current = (fn) => {
    if (!current) return
    save(lists.map((l) => (l.name === current.name ? { ...l, items: fn(l.items) } : l)))
  }

  // One add at a time, on the lists as the one before left them: two lookups can finish together.
  const adding = useRef<Promise<unknown>>(Promise.resolve())
  const add = (inst: Instrument) => {
    const run = async () => {
      const now = settingsBox.get()?.watchlists ?? []
      const to = now.find((l) => l.name === params.list) ?? now[0]
      if (to?.items.some((i) => i.symbol === inst.symbol)) return
      const next = to ? now.map((l) => (l === to ? { ...l, items: [...l.items, toItem(inst)] } : l)) : [{ name: 'Main', items: [toItem(inst)] }]
      // The answer can come before the settings event, so the next add reads it from here.
      settingsBox.set(await tasty.updateSettings({ watchlists: next }))
      if (!to) update({ list: 'Main' })
    }
    adding.current = adding.current.then(run).catch((e) => setErr(cleanError(e)))
  }

  const select = useCallback(
    (i: WatchItem) => setLinked(params.link, { symbol: i.symbol, instrumentType: i.instrumentType, streamerSymbol: i.streamerSymbol }),
    [params.link]
  )

  const importRemote = async () => {
    setErr(null)
    try {
      const remote = await tasty.remoteWatchlists()
      const names = new Set(lists.map((l) => l.name))
      const merged = [...lists, ...remote.map((r) => ({ ...r, name: names.has(r.name) ? `${r.name} (tt)` : r.name }))]
      save(merged)
    } catch (e) {
      setErr(cleanError(e))
    }
  }

  const newList = () => {
    const name = prompt('New watchlist name')?.trim()
    if (!name || lists.some((l) => l.name === name)) return
    save([...lists, { name, items: [] }])
    update({ list: name })
  }

  const deleteList = () => {
    if (!current || !confirm(`Delete watchlist "${current.name}"?`)) return
    save(lists.filter((l) => l.name !== current.name))
    update({ list: undefined })
  }

  // Keep latest props in refs so canvas loop never tears down on selection changes.
  const selectedSymRef = useRef(linked?.symbol)
  const selectRef = useRef(select)
  selectRef.current = select
  const redrawRef = useRef<() => void>(() => {})

  useEffect(() => {
    if (selectedSymRef.current !== linked?.symbol) {
      selectedSymRef.current = linked?.symbol
      redrawRef.current()
    }
  }, [linked?.symbol])

  useLayoutEffect(() => {
    const scrollEl = scrollRef.current
    const canvas = canvasRef.current
    if (!scrollEl || !canvas || !items.length) return
    const ctx = canvas.getContext('2d', { alpha: false })
    if (!ctx) return
    const theme = getGridTheme()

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

    const drawHeader = () => {
      ctx.fillStyle = theme.panel
      ctx.fillRect(0, 0, width, HEADER_H)
      ctx.font = theme.fontHead
      ctx.fillStyle = theme.muted
      ctx.textBaseline = 'middle'
      const midY = HEADER_H / 2
      for (let i = 0; i < cols.length; i++) {
        const c = cols[i]
        if (!c.label) continue
        ctx.textAlign = c.align
        const tx = c.align === 'left' ? c.x + PAD_X : c.x + c.w - PAD_X
        ctx.fillText(c.label, tx, midY)
      }
      ctx.strokeStyle = theme.lineStrong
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

      if (full) {
        ctx.fillStyle = isSelected ? theme.selected : theme.panel
        ctx.fillRect(0, y, width, ROW_H)
        if (isHover && !isSelected) {
          ctx.fillStyle = theme.hover
          ctx.fillRect(0, y, width, ROW_H)
        }
        if (isSelected) {
          ctx.fillStyle = theme.accent
          ctx.fillRect(0, y, 2, ROW_H)
        }
      }

      const ref = q?.prevClose
      const last = q?.last ?? (q?.bid !== undefined && q?.ask !== undefined ? (q.bid + q.ask) / 2 : undefined)
      const chg = last !== undefined && ref ? last - ref : q?.change
      const pct = chg !== undefined && ref ? chg / ref : undefined
      const dirColor = chg === undefined || !Number.isFinite(chg) || chg === 0 ? theme.text : chg > 0 ? theme.up : theme.down
      const dirColorRow = chg === undefined || !Number.isFinite(chg) || chg === 0 ? COLOR_TEXT : chg > 0 ? COLOR_UP : COLOR_DOWN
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
            const cx = c.x + c.w - 11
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

        let txt = '—'
        let color = theme.text
        let colorRow = COLOR_TEXT
        let bold = false
        let fDir = 0
        let slot = 0
        switch (c.id) {
          case 'sym':
            slot = 0
            txt = item.symbol
            bold = true
            break
          case 'last':
            slot = 1
            txt = fmtPrice(last)
            color = dirColor
            colorRow = dirColorRow
            fDir = flashDir[base]
            break
          case 'chg':
            slot = 2
            txt = fmtSigned(chg)
            color = dirColor
            colorRow = dirColorRow
            break
          case 'pct':
            slot = 3
            txt = fmtPct(pct)
            color = dirColor
            colorRow = dirColorRow
            break
          case 'bid':
            slot = 4
            txt = fmtPrice(q?.bid)
            fDir = flashDir[base + 1]
            break
          case 'ask':
            slot = 5
            txt = fmtPrice(q?.ask)
            fDir = flashDir[base + 2]
            break
          case 'vol':
            slot = 6
            txt = fmtInt(q?.volume)
            color = theme.muted
            colorRow = COLOR_MUTED
            break
          case 'high':
            slot = 7
            txt = q?.high !== undefined ? q.high.toFixed(2) : '—'
            color = theme.muted
            colorRow = COLOR_MUTED
            break
          case 'low':
            slot = 8
            txt = q?.low !== undefined ? q.low.toFixed(2) : '—'
            color = theme.muted
            colorRow = COLOR_MUTED
            break
        }

        const ci = cellBase + slot
        if (!full && drawnText[ci] === txt && drawnColor[ci] === color && drawnFlash[ci] === fDir) continue
        drawnText[ci] = txt
        drawnColor[ci] = color
        drawnFlash[ci] = fDir

        if (!full) {
          ctx.fillStyle = isSelected ? theme.selected : theme.panel
          ctx.fillRect(c.x, y, c.w, ROW_H - 1)
          if (isHover && !isSelected) {
            ctx.fillStyle = theme.hover
            ctx.fillRect(c.x, y, c.w, ROW_H - 1)
          }
        }
        if (fDir !== 0) {
          ctx.fillStyle = fDir > 0 ? theme.upFlash : theme.downFlash
          ctx.fillRect(c.x, y, c.w, ROW_H - 1)
        }

        const tx = c.align === 'left' ? c.x + PAD_X : c.x + c.w - PAD_X
        const a = atlas ?? (atlas = tryGetNumericAtlas(dpr, theme))
        if (!bold && c.align === 'right' && a && drawNumericRight(ctx, a, txt, colorRow, tx, midY)) continue
        const f = bold ? theme.fontBold : theme.font
        if (f !== curFont) ctx.font = curFont = f
        ctx.fillStyle = color
        if (c.align !== curAlign) ctx.textAlign = curAlign = c.align
        ctx.fillText(txt, tx, midY)
      }

      if (full) {
        ctx.fillStyle = theme.rowBorder
        ctx.fillRect(0, y + ROW_H - 1, width, 1)
      }
    }

    const paint = () => {
      raf = 0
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
      dpr = window.devicePixelRatio || 1
      atlas = tryGetNumericAtlas(dpr, theme)
      width = Math.max(1, scrollEl.clientWidth)
      height = Math.max(1, scrollEl.clientHeight)
      canvas.width = Math.round(width * dpr)
      canvas.height = Math.round(height * dpr)
      canvas.style.width = `${width}px`
      canvas.style.height = `${height}px`
      cols = layoutCols(width)
      fullDirty = true
      schedule()
    }

    redrawRef.current = () => {
      fullDirty = true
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

    const onClick = (e: MouseEvent) => {
      const r = rowAt(e.clientY)
      if (r < 0) return
      const rect = canvas.getBoundingClientRect()
      const x = e.clientX - rect.left
      const actCol = cols[cols.length - 1]
      const item = items[r]
      if (actCol && x >= actCol.x) {
        mutateRef.current((list) => list.filter((y) => y.symbol !== item.symbol))
      } else {
        selectRef.current(item)
      }
    }

    // Expose read-only inspection handle for tests/startup probe (mirrors Chart's __engine).
    ;(canvas as unknown as Record<string, unknown>).__grid = {
      rowCount: () => n,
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
    canvas.addEventListener('click', onClick)
    const ro = new ResizeObserver(resize)
    ro.observe(scrollEl)
    resize()
    paint()

    return () => {
      destroyed = true
      if (raf) cancelAnimationFrame(raf)
      if (flashTimer !== null) clearTimeout(flashTimer)
      offFlush()
      for (const u of unsubs) u()
      scrollEl.removeEventListener('scroll', onScroll)
      canvas.removeEventListener('mousemove', onMove)
      canvas.removeEventListener('mouseleave', onLeave)
      canvas.removeEventListener('click', onClick)
      ro.disconnect()
    }
  }, [items])

  return (
    <div className="panel">
      <Toolbar>
        <LinkPicker value={params.link} onChange={(link) => update({ link })} />
        <select value={current?.name ?? ''} onChange={(e) => (e.target.value === '__new' ? newList() : update({ list: e.target.value }))}>
          {lists.map((l) => (
            <option key={l.name} value={l.name}>
              {l.name}
            </option>
          ))}
          <option value="__new">New list…</option>
        </select>
        <SymbolInput keepAll onResolve={add} placeholder="Add symbol" />
        <span className="spacer" />
        <button onClick={() => void importRemote()} title="Import your tastytrade watchlists">
          Import
        </button>
        {current && (
          <button className="icon" onClick={deleteList} title="Delete this list">
            <Icon name="trash" />
          </button>
        )}
      </Toolbar>
      {err && <div className="error-box">{err}</div>}
      {!current?.items.length ? (
        <Empty>Type a symbol above: AAPL, /ES, /CL, SPY…</Empty>
      ) : (
        <div className="scroll grid-scroll" ref={scrollRef}>
          <div className="grid-sticky">
            <canvas className="grid-canvas" ref={canvasRef} aria-label="Watchlist" />
          </div>
          <div className="grid-spacer" style={{ height: HEADER_H + items.length * ROW_H }} />
        </div>
      )}
    </div>
  )
}

function toItem(i: Instrument): WatchItem {
  return { symbol: i.symbol, instrumentType: i.instrumentType, streamerSymbol: i.streamerSymbol }
}

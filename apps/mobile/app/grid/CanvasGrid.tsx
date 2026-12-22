/**
 * A dense table drawn in one UI.Canvas (Skia). No layout tree per cell: the
 * draw callback reads the stores and paints text from a paragraph cache, so a
 * streaming tick costs one picture record instead of a CoreText relayout per
 * changed cell (the cost the desktop spike measured). Scrolling is a native
 * UI.Scroll over the canvas; its offset is a value the draw reads.
 */
import { Gestures, useGesture } from 'one/gestures'
import * as UI from 'one/ui'
import { useValue, type Value } from 'one/values'
import { useEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode } from 'react'
import { color, textCache, type GridPalette } from './textCache'
import { TEST_HOOKS } from '../../lib/hooks'
import { noCanvas } from '../../lib/testing'
import { useStore } from '../../lib/store'

export type SkContext = Parameters<ComponentProps<typeof UI.Canvas>['draw']>[0]
type ScrollHandle = { scrollTo(o: { x: number; y: number; animated?: boolean }): void }

export interface GridColumn {
  id: string
  /** points; the last column with `flex` takes the rest */
  width: number
  flex?: boolean
  align: 'left' | 'right' | 'center'
}

export interface GridCell {
  text: string
  color: string
  /** background (flash, staged, ITM) */
  bg?: string
  bold?: boolean
  size?: number
}

export interface CanvasGridProps {
  rows: number
  rowHeight: number
  columns: GridColumn[]
  cell: (row: number, col: number) => GridCell | null
  /** clear views over the rows that scroll with them (swipe actions) */
  rowLayer?: ReactNode
  rowBackground?: (row: number) => string | undefined
  /** extra painting per row (sparklines) */
  paintRow?: (canvas: SkContext, row: number, y: number, width: number) => void
  /** redraw when any of these change */
  signals: readonly Value<number>[]
  palette: GridPalette
  onTap?: (row: number, col: number) => void
  onLongPress?: (row: number, col: number) => void
  /** first visible row on mount */
  initialRow?: number
  /** a marker line under this row (ATM) */
  markerAfterRow?: number
  testID?: string
  children?: ReactNode
}

export function CanvasGrid(p: CanvasGridProps) {
  const host = useRef<HTMLDivElement | null>(null)
  const [size, setSize] = useState({ w: 0, h: 0 })
  const scrollY = useValue(0)
  const flashClock = useValue(0)
  const propsRef = useRef(p)
  propsRef.current = p
  const redraw = useValue(0)
  const still = useStore(noCanvas)

  useEffect(() => {
    const el = host.current
    if (!el) return
    const measure = () => {
      const r = el.getBoundingClientRect()
      setSize((s) => (Math.round(r.width) === s.w && Math.round(r.height) === s.h ? s : { w: Math.round(r.width), h: Math.round(r.height) }))
    }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  // Re-draw when props that the draw reads change (rows, columns, selection).
  useEffect(() => {
    redraw.set(redraw.get() + 1)
  })

  // Flashes fade without another tick: one extra draw after the flash window.
  useEffect(() => {
    let t: ReturnType<typeof setTimeout> | null = null
    const offs = p.signals.map((s) =>
      s.subscribe(() => {
        if (t) clearTimeout(t)
        t = setTimeout(() => flashClock.set(flashClock.get() + 1), 380)
      })
    )
    return () => {
      offs.forEach((o) => o())
      if (t) clearTimeout(t)
    }
  }, [p.signals, flashClock])

  const widths = useMemo(() => {
    const fixed = p.columns.reduce((n, c) => n + (c.flex ? 0 : c.width), 0)
    const flexCount = p.columns.filter((c) => c.flex).length || 1
    const share = Math.max(0, size.w - fixed) / flexCount
    return p.columns.map((c) => (c.flex ? Math.max(c.width, share) : c.width))
  }, [p.columns, size.w])

  const signals = useMemo(() => [...p.signals, scrollY, flashClock, redraw], [p.signals, scrollY, flashClock, redraw])

  const draw = (canvas: SkContext) => {
    const q = propsRef.current
    const pal = q.palette
    const top = scrollY.get()
    const first = Math.max(0, Math.floor(top / q.rowHeight))
    const last = Math.min(q.rows, Math.ceil((top + size.h) / q.rowHeight))
    const D = UI.Drawing
    const paint = textCache.fillPaint()
    paint.setColor(color(pal.panel))
    canvas.drawRect(D.XYWHRect(0, 0, size.w, size.h), paint)
    for (let r = first; r < last; r++) {
      const y = r * q.rowHeight - top
      const bg = q.rowBackground?.(r)
      if (bg) {
        paint.setColor(color(bg))
        canvas.drawRect(D.XYWHRect(0, y, size.w, q.rowHeight), paint)
      }
      let x = 0
      for (let c = 0; c < q.columns.length; c++) {
        const w = widths[c]
        const cell = q.cell(r, c)
        if (cell) {
          if (cell.bg) {
            paint.setColor(color(cell.bg))
            canvas.drawRect(D.XYWHRect(x + 1, y + 2, w - 2, q.rowHeight - 4), paint)
          }
          textCache.draw(canvas, cell.text, cell.color, cell.size ?? 13, cell.bold ? 700 : 500, x + 6, w - 12, y, q.rowHeight, q.columns[c].align)
        }
        x += w
      }
      q.paintRow?.(canvas, r, y, size.w)
      paint.setColor(color(pal.line))
      canvas.drawRect(D.XYWHRect(0, y + q.rowHeight - 1, size.w, 1), paint)
      if (q.markerAfterRow === r) {
        paint.setColor(color(pal.accent))
        canvas.drawRect(D.XYWHRect(0, y + q.rowHeight - 1.5, size.w, 2), paint)
      }
    }
  }

  const hit = (x: number, y: number) => {
    const q = propsRef.current
    const row = Math.floor(y / q.rowHeight)
    if (row < 0 || row >= q.rows) return null
    let acc = 0
    for (let c = 0; c < widths.length; c++) {
      acc += widths[c]
      if (x < acc) return { row, col: c }
    }
    return { row, col: widths.length - 1 }
  }

  const gestures = useGesture(
    useMemo(
      () =>
        Gestures.exclusive(
          Gestures.longPress({
            minDurationMs: 450,
            onStart: (e) => {
              const h = hit(e.x, e.y)
              if (h) propsRef.current.onLongPress?.(h.row, h.col)
            }
          }),
          Gestures.tap({
            onEnd: (e, ok) => {
              if (!ok) return
              const h = hit(e.x, e.y)
              if (h) propsRef.current.onTap?.(h.row, h.col)
            }
          })
        ),
      // eslint-disable-next-line react-hooks/exhaustive-deps
      [widths]
    )
  )

  const scroller = useRef<ScrollHandle | null>(null)
  useEffect(() => {
    if (!p.initialRow || !size.h) return
    const y = Math.max(0, p.initialRow * p.rowHeight - size.h / 2)
    scroller.current?.scrollTo({ x: 0, y, animated: false })
    scrollY.set(y)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p.initialRow, size.h > 0])

  return (
    <div ref={host} data-testid={p.testID} style={{ flex: 1, minHeight: 0, position: 'relative' }}>
      {size.w > 0 && size.h > 0 && !(TEST_HOOKS && still) ? (
        <div style={{ position: 'absolute', left: 0, top: 0, width: size.w, height: size.h }}>
          <UI.Canvas width={size.w} height={size.h} signals={signals} draw={draw} />
        </div>
      ) : null}
      <UI.Scroll
        style={{ position: 'absolute', left: 0, top: 0, right: 0, bottom: 0 }}
        ref={scroller as never}
        scrollOffset={scrollY}
      >
        <div ref={gestures} style={{ height: Math.max(size.h, p.rows * p.rowHeight), width: '100%' }}>{p.rowLayer}</div>
      </UI.Scroll>
      {p.children}
    </div>
  )
}


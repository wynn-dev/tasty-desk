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
import { useSize } from '../size'
import { TEST_HOOKS } from '../../lib/hooks'
import { noCanvas } from '../../lib/testing'
import { useStore } from '../../lib/store'
import { rowAtCentre } from '../../lib/chain'
import { TAP_DRIFT } from '../../lib/tap'
import { useOpenAt, type OpenAt, type ScrollEvent } from './openAt'
import { useTaps } from './taps'

/** how far a cell's two lines stand from its middle */
const SUB_DY = 6.5

export type SkContext = Parameters<ComponentProps<typeof UI.Canvas>['draw']>[0]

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
  /** the background fills the cell, so a run of cells reads as one band */
  fill?: boolean
  /** move the text up or down (room for a mark in the same cell) */
  dy?: number
  /** a second, smaller line under the text */
  sub?: { text: string; color: string; size: number }
}

/** What an overlay needs to place itself on the rows. */
export interface GridGeometry {
  top: number
  width: number
  height: number
  rowHeight: number
  /** x of each column, and the width as the last entry */
  xs: number[]
  first: number
  last: number
}

export interface CanvasGridProps {
  /** how much larger the table is on screen than the sizes given here (lib/gridFit.ts) */
  zoom?: number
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
  /** the row the table opens on, in the middle (see openAt.ts) */
  openAt?: OpenAt
  rowId?: (row: number) => string | number
  /** where the view stands, in points on screen: at every scroll, and when its size changes */
  onView?: (top: number, height: number) => void
  /** empty room under the last row, in points: what a bar that is not there now will take, so its coming moves nothing */
  tail?: number
  /** drawn over the visible rows (level lines, marks) */
  overlay?: (canvas: SkContext, g: GridGeometry) => void
  testID?: string
  children?: ReactNode
}

export function CanvasGrid(p: CanvasGridProps) {
  const host = useRef<HTMLDivElement | null>(null)
  const size = useSize(host)
  const scrollY = useValue(0)
  // test builds: where a finger scrolled to (native writes to scrollY call no subscribers)
  const heard = useValue(0)
  const flashClock = useValue(0)
  const zoom = p.zoom ?? 1
  const propsRef = useRef(p)
  propsRef.current = p
  // a finger's scroll only comes as an event, one of the app's own only as a value
  useEffect(() => {
    if (!size.h) return
    const tell = () => propsRef.current.onView?.(scrollY.get(), size.h)
    tell()
    return scrollY.subscribe(tell)
  }, [scrollY, size.h, zoom])
  const redraw = useValue(0)
  const still = useStore(noCanvas)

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
    const share = Math.max(0, size.w / zoom - fixed) / flexCount
    return p.columns.map((c) => (c.flex ? Math.max(c.width, share) : c.width))
  }, [p.columns, size.w, zoom])

  const signals = useMemo(() => [...p.signals, scrollY, flashClock, redraw], [p.signals, scrollY, flashClock, redraw])

  const draw = (canvas: SkContext) => {
    const q = propsRef.current
    const pal = q.palette
    // everything below is at the standard text size; the canvas enlarges it
    const width = size.w / zoom
    const height = size.h / zoom
    const top = scrollY.get() / zoom
    const first = Math.max(0, Math.floor(top / q.rowHeight))
    const last = Math.min(q.rows, Math.ceil((top + height) / q.rowHeight))
    canvas.save()
    canvas.scale(zoom, zoom)
    const D = UI.Drawing
    const paint = textCache.fillPaint()
    paint.setColor(color(pal.panel))
    canvas.drawRect(D.XYWHRect(0, 0, width, height), paint)
    for (let r = first; r < last; r++) {
      const y = r * q.rowHeight - top
      const bg = q.rowBackground?.(r)
      if (bg) {
        paint.setColor(color(bg))
        canvas.drawRect(D.XYWHRect(0, y, width, q.rowHeight), paint)
      }
      let x = 0
      for (let c = 0; c < q.columns.length; c++) {
        const w = widths[c]
        const cell = q.cell(r, c)
        if (cell) {
          if (cell.bg) {
            paint.setColor(color(cell.bg))
            canvas.drawRect(cell.fill ? D.XYWHRect(x, y, w, q.rowHeight) : D.XYWHRect(x + 1, y + 2, w - 2, q.rowHeight - 4), paint)
          }
          textCache.draw(canvas, cell.text, cell.color, cell.size ?? 13, cell.bold ? 700 : 500, x + 6, w - 12, y + (cell.dy ?? (cell.sub ? -SUB_DY : 0)), q.rowHeight, q.columns[c].align)
          if (cell.sub) textCache.draw(canvas, cell.sub.text, cell.sub.color, cell.sub.size, 500, x + 6, w - 12, y + SUB_DY + 1, q.rowHeight, q.columns[c].align)
        }
        x += w
      }
      q.paintRow?.(canvas, r, y, width)
      paint.setColor(color(pal.line))
      canvas.drawRect(D.XYWHRect(0, y + q.rowHeight - 1 / zoom, width, 1 / zoom), paint)
    }
    if (q.overlay) {
      const xs = [0]
      for (const w of widths) xs.push(xs[xs.length - 1] + w)
      q.overlay(canvas, { top, width, height, rowHeight: q.rowHeight, xs, first, last })
    }
    canvas.restore()
  }

  const hit = (x: number, y: number) => {
    const q = propsRef.current
    const row = Math.floor(y / zoom / q.rowHeight)
    if (row < 0 || row >= q.rows) return null
    let acc = 0
    for (let c = 0; c < widths.length; c++) {
      acc += widths[c]
      if (x / zoom < acc) return { row, col: c }
    }
    return { row, col: widths.length - 1 }
  }

  const taps = useTaps()
  const tapped = useRef<(row: number) => void>(() => {})
  const gestures = useGesture(
    useMemo(
      () =>
        Gestures.exclusive(
          Gestures.longPress({
            minDurationMs: 450,
            maxDist: TAP_DRIFT,
            onStart: (e) => {
              const h = taps.deliberate() ? hit(e.x, e.y) : null
              if (h) propsRef.current.onLongPress?.(h.row, h.col)
            }
          }),
          Gestures.tap({
            maxDist: TAP_DRIFT,
            onPointers: taps.onPointers,
            onEnd: (e, ok) => {
              const h = ok && taps.deliberate() ? hit(e.x, e.y) : null
              if (!h) return
              tapped.current(h.row)
              propsRef.current.onTap?.(h.row, h.col)
            }
          })
        ),
      // eslint-disable-next-line react-hooks/exhaustive-deps
      [widths, zoom]
    )
  )

  const rowH = p.rowHeight * zoom
  const place = useOpenAt({ openAt: p.openAt, rows: p.rows, rowHeight: rowH, width: size.w, height: size.h, offset: scrollY, rowId: p.rowId })
  tapped.current = place.tapped

  return (
    <div ref={host} data-testid={p.testID} style={{ flex: 1, minHeight: 0, position: 'relative' }}>
      {size.w > 0 && size.h > 0 && !(TEST_HOOKS && still) ? (
        <div style={{ position: 'absolute', left: 0, top: 0, width: size.w, height: size.h }}>
          <UI.Canvas width={size.w} height={size.h} signals={signals} draw={draw} />
        </div>
      ) : null}
      <UI.Scroll
        style={{ position: 'absolute', left: 0, top: 0, right: 0, bottom: 0 }}
        scrollOffset={scrollY}
        {...place.props}
        onScroll={(e: ScrollEvent) => {
          taps.onScroll(e)
          place.props.onScroll(e)
          propsRef.current.onView?.(e.offset.y, size.h)
          if (TEST_HOOKS && still) heard.set(e.offset.y)
        }}
      >
        <div ref={gestures} style={{ height: Math.max(size.h, p.rows * rowH + (p.tail ?? 0)), width: '100%' }}>
          {/* not on the div over it: a click handler there would take the canvas's own taps */}
          {p.rowLayer ? <div onClickCapture={taps.onClickCapture}>{p.rowLayer}</div> : null}
        </div>
      </UI.Scroll>
      {TEST_HOOKS && still && p.rowId ? <CentreRow offsets={[scrollY, heard]} rows={p.rows} rowHeight={rowH} height={size.h} rowId={p.rowId} testID={`${p.testID}-centre`} /> : null}
      {p.children}
    </div>
  )
}

/** Test builds with the canvas off: the row in the middle of the view, as text. */
function CentreRow(p: { offsets: readonly [Value<number>, Value<number>]; rows: number; rowHeight: number; height: number; rowId: (row: number) => string | number; testID: string }) {
  const [a, b] = p.offsets
  const [y, setY] = useState(a.get())
  useEffect(() => {
    const offs = [a, b].map((v) => v.subscribe(() => setY(v.get())))
    return () => offs.forEach((o) => o())
  }, [a, b])
  if (!p.rows || !p.height) return null
  return (
    <button type="button" data-testid={p.testID} style={{ position: 'absolute', left: 4, top: 4, fontSize: 10 }}>
      {String(p.rowId(rowAtCentre(y, p.rowHeight, p.height, p.rows)))}
    </button>
  )
}

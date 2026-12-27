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
import { rbox } from './ink'
import { color, textCache, type GridPalette } from './textCache'
import { useSize } from '../size'
import { TEST_HOOKS } from '../../lib/hooks'
import { noCanvas } from '../../lib/testing'
import { useStore } from '../../lib/store'
import { rowAtCentre } from '../../lib/chain'
import { TAP_DRIFT } from '../../lib/tap'
import { useOpenAt, type OpenAt, type ScrollEvent } from './openAt'
import { useTaps } from './taps'

/** between a cell's edge and its text */
const PAD = 6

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
  /** the ground behind the whole cell, so a run of cells reads as one band */
  bg?: string
  /** a filled shape around the text: this one is picked */
  pill?: string
  weight?: number
  size?: number
  /** move the text up or down */
  dy?: number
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
  /** from where to where each text of a row goes: a line on the row leaves them free */
  texts: (row: number) => (readonly [number, number])[]
}

/** For what stands beside the table and moves with it. */
export interface GridHandle {
  top(): number
  /** scroll there, no further than its ends; says where that is */
  move(top: number): number
  box(): DOMRect
}

export interface CanvasGridProps {
  handle?: { current: GridHandle | null }
  /** how much larger the table is on screen than the sizes given here (lib/gridFit.ts) */
  zoom?: number
  rows: number
  rowHeight: number
  columns: GridColumn[]
  cell: (row: number, col: number) => GridCell | null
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
  /** what the system's bars cover at the foot, in points: the rows run beneath them, and end above them */
  foot?: number
  /** drawn on the rows' ground and under their text (the chart, level lines) */
  under?: (canvas: SkContext, g: GridGeometry) => void
  /** drawn over the text (tags, marks) */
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
  const zoom = p.zoom ?? 1
  // the part of the view that nothing covers
  const clear = Math.max(0, size.h - (p.foot ?? 0))
  const propsRef = useRef(p)
  propsRef.current = p
  // a finger's scroll only comes as an event, one of the app's own only as a value
  useEffect(() => {
    if (!clear) return
    const tell = () => propsRef.current.onView?.(scrollY.get(), clear)
    tell()
    return scrollY.subscribe(tell)
  }, [scrollY, clear, zoom])
  const redraw = useValue(0)
  const still = useStore(noCanvas)

  // Re-draw when props that the draw reads change (rows, columns, selection).
  useEffect(() => {
    redraw.set(redraw.get() + 1)
  })

  const widths = useMemo(() => {
    const fixed = p.columns.reduce((n, c) => n + (c.flex ? 0 : c.width), 0)
    const flexCount = p.columns.filter((c) => c.flex).length || 1
    const share = Math.max(0, size.w / zoom - fixed) / flexCount
    return p.columns.map((c) => (c.flex ? Math.max(c.width, share) : c.width))
  }, [p.columns, size.w, zoom])

  const signals = useMemo(() => [...p.signals, scrollY, redraw], [p.signals, scrollY, redraw])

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
    const xs = [0]
    for (const w of widths) xs.push(xs[xs.length - 1] + w)
    const cells: (GridCell | null)[][] = []
    for (let r = first; r < last; r++) {
      const y = r * q.rowHeight - top
      const row = q.columns.map((_, c) => q.cell(r, c))
      cells.push(row)
      row.forEach((cell, c) => {
        if (!cell?.bg) return
        paint.setColor(color(cell.bg))
        canvas.drawRect(D.XYWHRect(xs[c], y, widths[c], q.rowHeight), paint)
      })
    }
    const extent = (cell: GridCell, c: number): readonly [number, number] => {
      const w = textCache.measure(cell.text, cell.size ?? 15, cell.weight ?? 500)
      const { align } = q.columns[c]
      const x = align === 'left' ? xs[c] + PAD : align === 'right' ? xs[c + 1] - PAD - w : (xs[c] + xs[c + 1] - w) / 2
      return [x, x + w]
    }
    const g: GridGeometry = {
      top,
      width,
      height,
      rowHeight: q.rowHeight,
      xs,
      first,
      last,
      texts: (r) => (cells[r - first] ?? []).flatMap((cell, c) => (cell ? [extent(cell, c)] : []))
    }
    q.under?.(canvas, g)
    for (let r = first; r < last; r++) {
      const y = r * q.rowHeight - top
      cells[r - first].forEach((cell, c) => {
        if (!cell) return
        if (cell.pill) {
          const [x0, x1] = extent(cell, c)
          const mid = (x0 + x1) / 2
          // whole beside the edge too
          const w = Math.min(Math.max(x1 - x0 + 14, 46), 2 * Math.min(mid, width - mid) - 3)
          rbox(canvas, mid - w / 2, y + 4, w, q.rowHeight - 8, 8, cell.pill)
        }
        textCache.draw(canvas, cell.text, cell.color, cell.size ?? 15, cell.weight ?? 500, xs[c] + PAD, widths[c] - 2 * PAD, y + (cell.dy ?? 0), q.rowHeight, q.columns[c].align)
      })
    }
    q.overlay?.(canvas, g)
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
  const place = useOpenAt({ openAt: p.openAt, rows: p.rows, rowHeight: rowH, width: size.w, height: clear, offset: scrollY, rowId: p.rowId })
  tapped.current = place.tapped
  const content = Math.max(size.h, p.rows * rowH + (p.foot ?? 0))
  const moved = useRef(place.move)
  moved.current = place.move
  useEffect(() => {
    const { handle } = propsRef.current
    if (!handle) return
    handle.current = {
      top: () => scrollY.get(),
      move: (to) => {
        const y = Math.max(0, Math.min(to, content - size.h))
        moved.current(y)
        return y
      },
      box: () => host.current!.getBoundingClientRect() as DOMRect
    }
  }, [content, size.h, scrollY])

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
          propsRef.current.onView?.(e.offset.y, clear)
          if (TEST_HOOKS && still) heard.set(e.offset.y)
        }}
      >
        <div ref={gestures} style={{ height: content, width: '100%' }} />
      </UI.Scroll>
      {TEST_HOOKS && still && p.rowId ? <CentreRow offsets={[scrollY, heard]} rows={p.rows} rowHeight={rowH} height={clear} rowId={p.rowId} testID={`${p.testID}-centre`} /> : null}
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

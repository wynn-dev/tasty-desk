// Where a table stands. A long table (the option chain) opens with one row in
// the middle, and goes back there only for a new opening: another symbol,
// another expiration, the first live price. Whatever else happens around it
// (a price ticks, a leg is staged, rows are added, the phone turns) it keeps
// its place: a row that moves under a finger stages the wrong strike.
import type { Value } from 'one/values'
import { useEffect, useRef } from 'react'
import { centredOffset, keptOffset, opensAgain, resized, type OpenState, type Space } from '../../lib/chain'

export interface OpenAt {
  /** centre again when this changes */
  key: string
  /** the line above this row goes to the middle */
  row: number
  /** the row comes from a live price; go there again when a cached one turns live */
  live: boolean
}

export type ScrollHandle = { scrollTo(o: { x: number; y: number; animated?: boolean }): void }
export interface ScrollEvent {
  phase: string
  offset: { x: number; y: number }
}

export function useOpenAt(o: {
  openAt?: OpenAt
  rows: number
  rowHeight: number
  /** the visible part; 0 until measured */
  width: number
  height: number
  offset: Value<number>
  /** identity of a row, so what is on screen stays there when rows are added before it */
  rowId?: (row: number) => string | number
}) {
  const scroller = useRef<ScrollHandle | null>(null)
  const st = useRef<{
    was: OpenState
    space?: Space
    ids: (string | number)[]
    /** the row last tapped, until a finger scrolls the table */
    tapped?: string | number
    /** where to go once the rows that make room for it are laid out */
    target?: number
  }>({ was: { key: undefined, live: false, touched: false }, ids: [] })
  const ids = o.openAt && o.rowId ? Array.from({ length: o.rows }, (_, i) => o.rowId!(i)) : []
  const sig = o.openAt ? `${o.rows}|${ids[0] ?? ''}|${ids[ids.length - 1] ?? ''}` : ''

  const go = (y: number) => {
    st.current.target = y
    scroller.current?.scrollTo({ x: 0, y, animated: false })
    o.offset.set(y)
  }

  useEffect(() => {
    const s = st.current
    if (!o.openAt || !o.height || !o.rows) return
    const now = { key: o.openAt.key, live: o.openAt.live }
    const space = { width: o.width, height: o.height, rowHeight: o.rowHeight }
    if (opensAgain(s.was, now)) {
      s.was.touched = false
      s.tapped = undefined
      go(centredOffset(o.openAt.row, o.rowHeight, o.height, o.rows))
    } else if (s.space) {
      // until a finger moves it, it stands where it was sent, also when the rows for that are not laid out yet
      const from = s.target ?? o.offset.get()
      let y = from
      // rows were added or dropped: the one at the top stays there
      const first = Math.max(0, Math.floor(y / s.space.rowHeight))
      const at = ids.indexOf(s.ids[first])
      if (at >= 0) y += (at - first) * s.space.rowHeight
      y = resized(y, s.space, space, o.rows)
      const keep = s.tapped === undefined ? -1 : ids.indexOf(s.tapped)
      y = keptOffset(y, o.rowHeight, o.height, keep < 0 ? undefined : keep * o.rowHeight)
      if (Math.abs(y - from) >= 0.5) go(y)
    }
    Object.assign(s.was, now)
    s.space = space
    s.ids = ids
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [o.openAt?.key, o.openAt?.live, o.width, o.height, o.rowHeight, sig])

  return {
    /** a finger acted on this row: from now on it stays in view */
    tapped: (row: number) => {
      st.current.was.touched = true
      st.current.tapped = o.rowId?.(row)
      st.current.target = undefined
    },
    /** a finger moves it from elsewhere (the chart beside it) */
    move: (y: number) => {
      st.current.was.touched = true
      st.current.tapped = undefined
      st.current.target = undefined
      scroller.current?.scrollTo({ x: 0, y, animated: false })
      o.offset.set(y)
    },
    props: {
      ref: scroller as never,
      // a tap near the clock (closing a sheet, say) would send the table to its first row
      scrollsToTop: !o.openAt,
      onScroll: (e: Pick<ScrollEvent, 'phase'>) => {
        if (e.phase !== 'drag-start') return
        st.current.was.touched = true
        st.current.tapped = undefined
        st.current.target = undefined
      },
      // the scroll view clamps to the content it has; once the new rows are laid out, go there again
      onContentLayout: () => {
        const y = st.current.target
        if (o.openAt && y !== undefined) go(y)
      }
    }
  }
}

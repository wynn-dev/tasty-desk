// Where a table opens. A long table (the option chain) opens with one row in
// the middle and goes back there when what it shows changes: another symbol,
// another expiration, the first live price, a fold or a rotation. Once a finger has
// moved it, it stays where the finger left it. It never scrolls because a
// price ticked: a row that moves under a finger stages the wrong strike.
import type { Value } from 'one/values'
import { useEffect, useRef } from 'react'
import { centredOffset, opensAgain, type OpenState } from '../../lib/chain'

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
  /** height of the visible part; 0 until measured */
  viewport: number
  offset: Value<number>
  /** identity of a row, so the row at the top stays there when rows are added before it */
  rowId?: (row: number) => string | number
}) {
  const scroller = useRef<ScrollHandle | null>(null)
  const st = useRef<OpenState & { first: (string | number)[]; target: number }>({ key: undefined, viewport: 0, ids: '', live: false, dragged: false, first: [], target: 0 })
  const ids = o.rowId ? Array.from({ length: o.rows }, (_, i) => o.rowId!(i)) : []
  const sig = o.openAt ? `${o.rows}|${ids[0] ?? ''}|${ids[ids.length - 1] ?? ''}` : ''

  const go = (y: number) => {
    st.current.target = y
    scroller.current?.scrollTo({ x: 0, y, animated: false })
    o.offset.set(y)
  }

  useEffect(() => {
    const s = st.current
    if (!o.openAt || !o.viewport || !o.rows) return
    const now = { key: o.openAt.key, viewport: o.viewport, ids: sig, live: o.openAt.live }
    if (opensAgain(s, now)) {
      s.dragged = false
      go(centredOffset(o.openAt.row, o.rowHeight, o.viewport, o.rows))
    } else if (s.dragged && s.ids !== sig) {
      const top = Math.max(0, Math.floor(o.offset.get() / o.rowHeight))
      const at = ids.indexOf(s.first[top])
      if (at >= 0 && at !== top) go(o.offset.get() + (at - top) * o.rowHeight)
    }
    Object.assign(s, now)
    s.first = ids
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [o.openAt?.key, o.openAt?.live, o.viewport, sig])

  return {
    ref: scroller as never,
    // a tap near the clock (closing a sheet, say) would send the table to its first row
    scrollsToTop: false,
    onScroll: (e: Pick<ScrollEvent, 'phase'>) => {
      if (e.phase === 'drag-start') st.current.dragged = true
    },
    // the scroll view clamps to the content it has; once the new rows are laid out, go there again
    onContentLayout: () => {
      const s = st.current
      if (o.openAt && !s.dragged && s.key !== undefined) go(s.target)
    }
  }
}

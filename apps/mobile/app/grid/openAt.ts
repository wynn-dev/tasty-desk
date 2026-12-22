// Where a table opens. A long table (the option chain) opens with one row in
// the middle and goes back there when what it shows changes: another symbol,
// another expiration, the first price, a fold or a rotation. Once a finger has
// moved it, it stays where the finger left it. It never scrolls because a
// price ticked: a row that moves under a finger stages the wrong strike.
import type { Value } from 'one/values'
import { useEffect, useRef } from 'react'
import { centredOffset } from '../../lib/chain'

export interface OpenAt {
  /** centre again when this changes */
  key: string
  /** the line above this row goes to the middle */
  row: number
}

export type ScrollHandle = { scrollTo(o: { x: number; y: number; animated?: boolean }): void }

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
  const st = useRef({ key: undefined as string | undefined, viewport: 0, ids: '', first: [] as (string | number)[], dragged: false, target: 0 })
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
    const moved = s.key !== o.openAt.key
    if (moved) s.dragged = false
    if (!s.dragged) {
      if (moved || s.viewport !== o.viewport || s.ids !== sig) go(centredOffset(o.openAt.row, o.rowHeight, o.viewport, o.rows))
    } else if (s.ids !== sig) {
      const top = Math.max(0, Math.floor(o.offset.get() / o.rowHeight))
      const now = ids.indexOf(s.first[top])
      if (now >= 0 && now !== top) go(o.offset.get() + (now - top) * o.rowHeight)
    }
    s.key = o.openAt.key
    s.viewport = o.viewport
    s.ids = sig
    s.first = ids
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [o.openAt?.key, o.viewport, sig])

  return {
    ref: scroller as never,
    onScroll: (e: { phase: string }) => {
      if (e.phase === 'drag-start' || e.phase === 'scroll-to-top') st.current.dragged = true
    },
    // the scroll view clamps to the content it has; once the new rows are laid out, go there again
    onContentLayout: () => {
      const s = st.current
      if (o.openAt && !s.dragged && s.key !== undefined) go(s.target)
    }
  }
}

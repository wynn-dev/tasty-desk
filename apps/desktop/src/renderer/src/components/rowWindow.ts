import { useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { flushSync } from 'react-dom'

/** Up to this many rows are simply all drawn. */
const ALL = 40
/** Rows drawn above and below what is in view, so that a scroll shows no gap. */
const SPARE = 10

/** A row to draw, by its place in the list, or the height of the rows left out after row `after`. */
export type Drawn = { at: number } | { after: string; height: number }

/**
 * Which rows of a long table to draw: those in view and a few around them.
 * Also always the one with the focus, its neighbours, for the arrows, and the rows Tab can go to next:
 * the nearest before and after it, and the first and the last of all. So Tab goes
 * from row to row as if all were drawn, and the focus survives a scroll.
 * `stops` says whether Tab stops in a row: not at a heading, or where the button is off.
 * `keep`: a row that is always drawn too, such as the one the arrow keys are on.
 *
 * `box` scrolls the table, and draws one `tr` for each of what this returns,
 * in this order, in its first `tbody`. Give each row its key, and a gap one made
 * of `after`: then no row that stays is ever moved, which would take its focus.
 * Rows can differ in height: they are measured, one not drawn yet counts as
 * high as the first. The browser keeps what is in view in place when that was wrong.
 */
export function useRowWindow(box: RefObject<HTMLElement | null>, keys: readonly string[], stops: (at: number) => boolean, keep?: string): { rows: Drawn[]; all: boolean } {
  /** `first` is the key of row `from`: when rows come or go above it, the same ones stay drawn. */
  const [view, setView] = useState({ from: 0, to: ALL, first: '', focused: '' })
  const heights = useRef(new Map<string, number>())
  const width = useRef(0)
  const all = keys.length <= ALL

  const heightOf = (i: number) => heights.current.get(keys[i]) ?? heights.current.get(keys[0]) ?? 22
  const moved = view.from && keys[view.from] !== view.first ? keys.indexOf(view.first) : -1
  const from = moved < 0 ? view.from : moved
  const to = view.to + from - view.from
  const focus = view.focused ? keys.indexOf(view.focused) : -1
  const stop = (i: number, step: 1 | -1) => {
    while (keys[i] && !stops(i)) i += step
    return i
  }
  const always = new Set([0, keys.length - 1, stop(0, 1), stop(keys.length - 1, -1)])
  if (focus >= 0) for (const i of [focus - 1, focus, focus + 1, stop(focus - 1, -1), stop(focus + 1, 1)]) always.add(i)
  if (keep !== undefined) always.add(keys.indexOf(keep))
  const rows: Drawn[] = []
  let last = ''
  let left = 0
  for (let i = 0; i < keys.length; i++) {
    const drawn = all || (i >= from && i < to) || always.has(i)
    if (!drawn) {
      left += heightOf(i)
      continue
    }
    if (left) rows.push({ after: last, height: left })
    left = 0
    last = keys[i]
    rows.push({ at: i })
  }

  const look = () => {
    const el = box.current
    const body = el?.querySelector('tbody')
    // not on screen: nothing to see, or to measure
    if (!el?.clientHeight || !body || all) return
    if (width.current !== el.clientWidth) {
      width.current = el.clientWidth
      heights.current.clear()
    }
    let focused = ''
    rows.forEach((r, n) => {
      if (!('at' in r)) return
      const tr = body.rows[n]
      heights.current.set(keys[r.at], tr.getBoundingClientRect().height)
      if (tr.contains(document.activeElement)) focused = keys[r.at]
    })
    let from = 0
    let y = 0
    for (; from < keys.length - 1 && y + heightOf(from) <= el.scrollTop; from++) y += heightOf(from)
    let to = from
    for (; to < keys.length && y < el.scrollTop + el.clientHeight; to++) y += heightOf(to)
    const last = keys.length
    // What is drawn stays while it has about enough to spare. Drawing one row more or less can move the
    // scroll by a pixel, as its height was a guess, and so the rows in view by one: followed at once, that went on for ever.
    const near = (v: { from: number; to: number }) =>
      v.from >= from - SPARE * 1.5 && v.from <= Math.max(0, from - SPARE / 2) && v.to >= Math.min(last, to + SPARE / 2) && v.to <= to + SPARE * 1.5
    const next = { from: Math.max(0, from - SPARE), to: to + SPARE, first: keys[Math.max(0, from - SPARE)], focused }
    setView((v) => (v.first === keys[v.from] && v.focused === focused && near(v) ? v : next))
  }
  const latest = useRef(look)
  useLayoutEffect(() => {
    latest.current = look
  })
  useLayoutEffect(look, [keys, from, to])
  const shown = keys.length > 0
  useLayoutEffect(() => {
    const el = box.current
    if (!el) return
    const focusin = () => latest.current()
    // at once: what a scroll brings into view is there in the same frame
    const now = () => flushSync(focusin)
    el.addEventListener('scroll', now, { passive: true })
    el.addEventListener('focusin', focusin)
    const ro = new ResizeObserver(now)
    ro.observe(el)
    return () => {
      el.removeEventListener('scroll', now)
      el.removeEventListener('focusin', focusin)
      ro.disconnect()
    }
  }, [shown])
  return { rows, all }
}

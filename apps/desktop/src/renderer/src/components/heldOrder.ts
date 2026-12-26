import { useEffect, useLayoutEffect, useReducer, useRef, type RefObject } from 'react'
import { menuIn } from './ContextMenu'
import { holdOrder } from './sort'

// A list whose rows have buttons does not move them under a hand: while one is
// in it, the rows on screen stay where they are.

/** The focus a click left in a list is no hand any more this long after the last press or key. */
const REST_MS = 3000
let touched = -REST_MS
/** the list last pressed or gone to with the keyboard */
let hand: Element | null = null
// keyup too: a menu or a dialog keeps its keys to itself
for (const type of ['pointerdown', 'keydown', 'keyup', 'focusin'])
  window.addEventListener(
    type,
    ({ target }) => {
      if (type !== 'focusin') touched = performance.now()
      if (target instanceof Element && target !== document.body) hand = target.closest('.scroll')
    },
    true
  )

/** A hand is in the list: the pointer, a key or a press just now, the menu of a row, or an order whose price is being changed or whose cancel is being asked about. */
export const inUse = (box: HTMLElement | null) =>
  !!box && (box.matches(':hover, [data-asking]') || (box.contains(document.activeElement) && performance.now() - touched < REST_MS) || menuIn(box) || !!box.querySelector('.frozen-change-row'))

/** The list takes the focus of what went from it, so that the arrows go on from there. */
export const keepFocus = () => void (document.activeElement === document.body && hand instanceof HTMLElement && hand.focus({ preventScroll: true }))

/** Why the arrow of a heading is hollow. */
export const LATE = 'Not in this order right now: rows stay in place while you use the list, and sort again once you leave it'
export const same = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((x, i) => x === b[i])

/**
 * The `keys` of a list in the order to draw them: `now`, or while the list is
 * `used` the rows it has, which are `late` once they differ. Draw a key that is
 * not in `now` faded and with nothing to press: it goes once the list is left.
 * A change of `view` (what the person sorts by, filters or finds) applies at
 * once. The list is drawn again when a hand comes and when it has left.
 */
export function useHeldOrder(box: RefObject<HTMLElement | null>, now: readonly string[], view: string, replaces?: (key: string) => string | undefined) {
  const drawn = useRef<{ view: string; keys: readonly string[] }>(undefined)
  const [, redraw] = useReducer((n: number) => n + 1, 0)
  const was = drawn.current
  const used = inUse(box.current)
  const keys = was?.view === view && used ? holdOrder(was.keys, now, replaces) : now
  useLayoutEffect(() => {
    drawn.current = { view, keys }
    if (hand === box.current) keepFocus()
  })
  useEffect(() => {
    if (!used) return
    const timer = setInterval(() => !inUse(box.current) && redraw(), 400)
    return () => clearInterval(timer)
  }, [used])
  const come = () => used || redraw()
  return { keys, used, late: !same(keys, now), watch: { onPointerEnter: come, onFocus: come } }
}

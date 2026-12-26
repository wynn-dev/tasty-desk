import { useLayoutEffect, useRef, type ComponentProps } from 'react'

/** The fade grows with the first pixels of what is hidden, up to this. */
const FADE_W = 24

/**
 * Tells `.side-scroll` how wide to fade each side, and how far from the edge: beyond a chosen cell pinned there, which
 * stays whole. A row that hides nothing has no mask to pay for.
 */
function markCuts(row: HTMLElement) {
  // a pixel is a divider under the clipped edge, or rounding
  const [left, right] = [row.scrollLeft, row.scrollWidth - row.clientWidth - row.scrollLeft].map((px) => (px <= 1 ? 0 : Math.min(FADE_W, px)))
  const on = row.querySelector('.on')
  const [box, cell] = [row.getBoundingClientRect(), on && getComputedStyle(on).position === 'sticky' ? on.getBoundingClientRect() : undefined]
  row.style.setProperty('--cut-left', `${left}px`)
  row.style.setProperty('--cut-right', `${right}px`)
  row.style.setProperty('--pin-left', `${left && cell && cell.left - box.left < 1 ? cell.width : 0}px`)
  row.style.setProperty('--pin-right', `${right && cell && box.right - cell.right < 1 ? cell.width : 0}px`)
  row.toggleAttribute('data-cut', left + right > 0)
}

/**
 * A row that scrolls sideways when it is too long, also with a plain mouse wheel, and fades where something is hidden.
 * The child with class `on` is brought into view when `chosen` changes, and when the row appears or changes size.
 */
export function SideScroll({ chosen, className = '', ...props }: ComponentProps<'div'> & { chosen?: string }) {
  const ref = useRef<HTMLDivElement>(null)
  const sizes = useRef<{ ro: ResizeObserver; seen: WeakSet<Element> }>(null)
  useLayoutEffect(() => {
    const row = ref.current!
    const mark = () => markCuts(row)
    // React's own wheel listener is passive: it couldn't keep what is around the row from scrolling too.
    const onWheel = (e: WheelEvent) => {
      if (e.deltaX || e.ctrlKey || row.scrollWidth - row.clientWidth <= 1) return
      const was = row.scrollLeft
      row.scrollLeft += e.deltaY
      if (row.scrollLeft !== was) e.preventDefault()
    }
    row.addEventListener('wheel', onWheel, { passive: false })
    row.addEventListener('scroll', mark, { passive: true })
    const ro = new ResizeObserver(mark)
    ro.observe(row)
    sizes.current = { ro, seen: new WeakSet() }
    return () => {
      row.removeEventListener('wheel', onWheel)
      row.removeEventListener('scroll', mark)
      ro.disconnect()
    }
  }, [])
  // What is hidden also changes with the cells: one that comes, goes or grows.
  useLayoutEffect(() => {
    const { ro, seen } = sizes.current!
    for (const cell of ref.current!.children) {
      if (seen.has(cell)) continue
      seen.add(cell)
      ro.observe(cell)
    }
  })
  useLayoutEffect(() => {
    const row = ref.current!
    if (chosen === undefined) return
    const show = () => {
      const el = row.querySelector<HTMLElement>('.on')
      if (!el) return
      // its own place, not the edge it may be pinned to
      el.style.position = 'static'
      const on = el.getBoundingClientRect()
      el.style.position = ''
      const box = row.getBoundingClientRect()
      if (on.left < box.left + FADE_W || on.right > box.right - FADE_W) row.scrollLeft += (on.left + on.right - box.left - box.right) / 2
      markCuts(row)
    }
    // It also calls back once when it starts, before the next paint.
    const ro = new ResizeObserver(show)
    ro.observe(row)
    return () => ro.disconnect()
  }, [chosen])
  return <div ref={ref} className={`side-scroll ${className}`} {...props} />
}

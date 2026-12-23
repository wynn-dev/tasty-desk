import { useLayoutEffect, useRef, type ComponentProps } from 'react'

/** As wide as the fade of `.side-scroll` in styles.css. */
const FADE_W = 24

/**
 * A row that scrolls sideways when it is too long, also with a plain mouse wheel, and fades where something is hidden.
 * The child with class `on` is brought into view when `chosen` changes, and when the row appears or changes size.
 */
export function SideScroll({ chosen, className = '', ...props }: ComponentProps<'div'> & { chosen?: string }) {
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const row = ref.current!
    // React's own wheel listener is passive: it couldn't keep what is around the row from scrolling too.
    const onWheel = (e: WheelEvent) => {
      if (e.deltaX || e.ctrlKey || row.scrollWidth - row.clientWidth <= 1) return
      const was = row.scrollLeft
      row.scrollLeft += e.deltaY
      if (row.scrollLeft !== was) e.preventDefault()
    }
    row.addEventListener('wheel', onWheel, { passive: false })
    return () => row.removeEventListener('wheel', onWheel)
  }, [])
  useLayoutEffect(() => {
    const row = ref.current!
    if (chosen === undefined) return
    const show = () => {
      const on = row.querySelector('.on')?.getBoundingClientRect()
      if (!on) return
      const box = row.getBoundingClientRect()
      if (on.left < box.left + FADE_W || on.right > box.right - FADE_W) row.scrollLeft += (on.left + on.right - box.left - box.right) / 2
    }
    // It also calls back once when it starts, before the next paint.
    const ro = new ResizeObserver(show)
    ro.observe(row)
    return () => ro.disconnect()
  }, [chosen])
  return <div ref={ref} className={`side-scroll ${className}`} {...props} />
}

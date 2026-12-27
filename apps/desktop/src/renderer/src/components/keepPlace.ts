import { useLayoutEffect, useRef, type RefObject } from 'react'

/**
 * A scrolling list keeps its place until the window closes: behind another tab,
 * where it loses it, and for each `view` of it by itself (a filter, a search).
 * A view opened for the first time starts at the top. `there`: whether the list
 * is drawn. An empty one may not be. Call the returned function before switching
 * views if a scroll event may still be pending.
 */
export function useKeepPlace(box: RefObject<HTMLElement | null>, view: string, there = true) {
  const places = useRef(new Map<string, number>())
  const save = useRef<() => void>(null)
  useLayoutEffect(() => {
    const el = box.current
    if (!el) return
    const back = () => void (el.scrollTop = places.current.get(view) ?? 0)
    back()
    let hidden = false
    const onScroll = () => {
      // a list taken off the screen jumps to its top by itself
      if (!hidden && el.isConnected && el.clientHeight) places.current.set(view, el.scrollTop)
    }
    save.current = onScroll
    const ro = new ResizeObserver(() => {
      const gone = !el.clientHeight
      if (hidden && !gone) back()
      hidden = gone
    })
    ro.observe(el)
    el.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      save.current = null
      ro.disconnect()
      el.removeEventListener('scroll', onScroll)
    }
  }, [view, there])
  return () => save.current?.()
}

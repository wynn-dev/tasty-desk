import { useLayoutEffect, useRef, type RefObject } from 'react'

/**
 * A scrolling list keeps its place until the window closes: behind another tab,
 * where it loses it, and for each `view` of it by itself (a filter, a search).
 * A view opened for the first time starts at the top. `there`: whether the list
 * is drawn; an empty one may not be.
 */
export function useKeepPlace(box: RefObject<HTMLElement | null>, view: string, there = true) {
  const places = useRef(new Map<string, number>())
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
    const ro = new ResizeObserver(() => {
      const gone = !el.clientHeight
      if (hidden && !gone) back()
      hidden = gone
    })
    ro.observe(el)
    el.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      ro.disconnect()
      el.removeEventListener('scroll', onScroll)
    }
  }, [view, there])
}

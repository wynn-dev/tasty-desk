import { useLayoutEffect, useState, type RefObject } from 'react'

/** An element's size in whole points; zero until it is laid out. */
export function useSize(ref: RefObject<HTMLElement | null>) {
  const [size, setSize] = useState({ w: 0, h: 0 })
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const measure = () => {
      const r = el.getBoundingClientRect()
      const [w, h] = [Math.round(r.width), Math.round(r.height)]
      setSize((s) => (w === s.w && h === s.h ? s : { w, h }))
    }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [ref])
  return size
}

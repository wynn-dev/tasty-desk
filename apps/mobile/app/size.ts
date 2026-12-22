import { useLayoutEffect, useState, type RefObject } from 'react'

/** An element's size in whole points; zero until it is laid out. An element that only appears later is measured when it does. */
export function useSize(ref: RefObject<HTMLElement | null>) {
  const [size, setSize] = useState({ w: 0, h: 0 })
  const [el, setEl] = useState<HTMLElement | null>(null)
  // after every render: a ref tells nobody when it changes
  useLayoutEffect(() => {
    setEl(ref.current)
  })
  useLayoutEffect(() => {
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
  }, [el])
  return size
}

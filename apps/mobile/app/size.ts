import { useLayoutEffect, useState, type RefObject } from 'react'

/** An element's size in whole points; zero until it is laid out. An element that only appears later is measured when it does. */
export function useSize(ref: RefObject<HTMLElement | null>) {
  const [size, setSize] = useState({ w: 0, h: 0 })
  const [el, setEl] = useState<HTMLElement | null>(null)
  // after every render: a ref tells nobody when it changes. Set only then: with
  // another update on its way, One draws again even for the value it has, and
  // an effect that sets it every time never lets go of the main thread
  useLayoutEffect(() => {
    if (ref.current !== el) setEl(ref.current)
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

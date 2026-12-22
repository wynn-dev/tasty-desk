/**
 * Windowed list for fixed-height rows: a scroll box, a spacer of the full
 * height and the visible slice positioned absolutely. UI.VirtualList measures
 * and re-measures rows whose data changes, which cost ~28 points of a core
 * with streaming rows in the desktop spike, so dense tables use this.
 */
import { useEffect, useRef, useState, type ReactNode } from 'react'

export function FixedList<T>({
  items,
  rowHeight,
  keyOf,
  render,
  overscan = 4,
  testID
}: {
  items: readonly T[]
  rowHeight: number
  keyOf: (item: T) => string | number
  render: (item: T, index: number) => ReactNode
  overscan?: number
  testID?: string
}) {
  const box = useRef<HTMLDivElement | null>(null)
  const [view, setView] = useState({ top: 0, height: 900 })
  useEffect(() => {
    const el = box.current
    if (!el) return
    const measure = () => {
      const h = el.getBoundingClientRect().height
      setView((v) => (Math.abs(v.height - h) < 1 ? v : { ...v, height: h }))
    }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  const first = Math.max(0, Math.floor(view.top / rowHeight) - overscan)
  const last = Math.min(items.length, Math.ceil((view.top + view.height) / rowHeight) + overscan)
  const rows: ReactNode[] = []
  for (let i = first; i < last; i++) {
    const it = items[i]!
    rows.push(
      <div key={keyOf(it)} style={{ position: 'absolute', top: i * rowHeight, left: 0, right: 0, height: rowHeight }}>
        {render(it, i)}
      </div>
    )
  }
  return (
    <div
      ref={box}
      data-testid={testID}
      style={{ flex: 1, minHeight: 0, overflowY: 'auto', overflowX: 'hidden', position: 'relative' }}
      onScroll={(e) => {
        const top = (e.currentTarget as HTMLDivElement).scrollTop
        setView((v) => (Math.floor(v.top / rowHeight) === Math.floor(top / rowHeight) ? v : { ...v, top }))
      }}
    >
      <div style={{ height: items.length * rowHeight, position: 'relative' }}>{rows}</div>
    </div>
  )
}

// Measures the phone's text size: the same line with the setting and without.
import { useEffect, useLayoutEffect, useRef } from 'react'
import { barText, clampText, measuredText, useTextScale } from '../lib/textScale'

const LINE = 'The quick brown fox 0123456789'
const line = { position: 'absolute', left: 0, top: 0, fontSize: 13, lineHeight: 1.3, whiteSpace: 'nowrap', opacity: 0 } as const

export function TextProbe() {
  const grown = useRef<HTMLSpanElement | null>(null)
  const plain = useRef<HTMLSpanElement | null>(null)
  useLayoutEffect(() => {
    const a = grown.current
    const b = plain.current
    if (!a || !b) return
    const measure = () => {
      const base = b.getBoundingClientRect().width
      if (base > 0) measuredText.set(clampText(a.getBoundingClientRect().width / base))
    }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(a)
    return () => ro.disconnect()
  }, [])

  const scale = useTextScale()
  useEffect(() => {
    // on the root, so sheets have it too
    const root = document.documentElement?.style
    root?.setProperty('--ts', String(scale))
    root?.setProperty('--tb', String(barText(scale)))
  }, [scale])

  return (
    <div aria-hidden style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, overflow: 'hidden', pointerEvents: 'none' }}>
      <span ref={grown} style={line}>
        {LINE}
      </span>
      <span ref={plain} style={{ ...line, textSizeAdjust: 'none' }}>
        {LINE}
      </span>
    </div>
  )
}

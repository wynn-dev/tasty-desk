// The one rule for touches in a table (lib/tap.ts), told by the table's own
// scroll events and by the raw finger. The canvas asks it before it acts, and
// buttons laid out in the table get a click only when it agrees.
import type { PointerBatch } from 'one/gestures'
import { useMemo, type MouseEvent } from 'react'
import { tapRule } from '../../lib/tap'

export function useTaps() {
  return useMemo(() => {
    const rule = tapRule(() => performance.now())
    return {
      deliberate: rule.deliberate,
      onScroll: (e: { phase: string }) => rule.scrolled(e.phase),
      onPointers: ({ phase, pointers, changed }: PointerBatch) => {
        const at = changed[0]
        if (phase === 'cancel') rule.cancelled()
        else if (phase === 'up') rule.up()
        // a second finger is no tap either
        else if (phase === 'down' && pointers.length > 1) rule.cancelled()
        else if (at) rule[phase === 'down' ? 'down' : 'moved'](at.windowX, at.windowY)
      },
      clicks: rule.clicks,
      onClickCapture: (e: MouseEvent) => {
        if (!rule.clicks()) e.stopPropagation()
      }
    }
  }, [])
}

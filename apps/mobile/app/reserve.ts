import { useReservedRegions, useWindowSize } from 'one'
import { useMemo } from 'react'
import { topRight, type Rect } from '../lib/layout'

/** The camera / status island in the top-right corner (Duo: 84x174 outer, 84x124 inner), if any. */
export function useTopRight(): Rect | null {
  const win = useWindowSize()
  const occ = useReservedRegions({ kind: 'occlusion' })
  return useMemo(() => topRight({ width: win.width, occlusions: occ.filter((o) => o.isActive).map((o) => o.frame) }), [win.width, occ])
}

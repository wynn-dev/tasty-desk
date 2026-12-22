// The window as it is now: size, fold, safe areas and what covers it.
import { useHinge, useReservedRegions, useSafeAreaInsets, useSizeClass, useWindowSegments, useWindowSize } from 'one'
import { useMemo } from 'react'
import { TEST_HOOKS } from '../lib/hooks'
import { spaceIn, type LayoutInput, type Space } from '../lib/layout'
import { useStore } from '../lib/store'
import { layoutOverride } from '../lib/testing'

/** Needs a UI.ReservedRegions.Provider around the window (App does that). */
export function useWindowShape(forced?: LayoutInput): LayoutInput {
  const override = useStore(layoutOverride)
  const force = forced ?? (TEST_HOOKS ? (override ?? undefined) : undefined)
  const win = useWindowSize()
  const { horizontal } = useSizeClass()
  const status = useHinge()?.status
  const segments = useWindowSegments()
  const occlusions = useReservedRegions({ kind: 'occlusion' })
  const { top, right, bottom, left } = useSafeAreaInsets()
  return useMemo(
    () =>
      force ?? {
        width: win.width,
        height: win.height,
        horizontal,
        hinge: status ? { status } : null,
        segments,
        occlusions: occlusions.filter((o) => o.isActive).map((o) => o.frame),
        insets: { top, right, bottom, left }
      },
    [force, win.width, win.height, horizontal, status, segments, occlusions, top, right, bottom, left]
  )
}

/** What to keep clear in the whole window. */
export function useSpace(): Space {
  const w = useWindowShape()
  return useMemo(() => spaceIn(w), [w])
}

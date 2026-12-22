// The window as it is now: size, fold, safe areas and what covers it.
import { useHinge, useReservedRegions, useSafeAreaInsets, useSizeClass, useWindowSegments, useWindowSize } from 'one'
import { useMemo } from 'react'
import { TEST_HOOKS } from '../lib/hooks'
import { pageIn, type LayoutInput } from '../lib/layout'
import { createStore, useStore } from '../lib/store'
import { auditing, layoutOverride } from '../lib/testing'

/** The window's shape for what is outside the desk: a sheet's own insets and regions are the sheet's. */
export const windowShape = createStore<LayoutInput | null>(null)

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

/** A page of its own, without the desk: where it scrolls (`room`: half open, one side of the fold) and what its content keeps clear. */
export function usePage() {
  const w = useWindowShape()
  const win = useWindowSize()
  const wide = useStore(auditing) && w.width > win.width
  return useMemo(() => {
    const { room, pad } = pageIn(w)
    // a forced pose stands at the bottom of the window, as the desk does
    return { pad, room: { ...room, width: wide ? w.width : undefined, marginTop: Math.max(0, win.height - w.height) } }
  }, [w, win.height, wide])
}

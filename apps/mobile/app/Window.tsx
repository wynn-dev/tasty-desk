// The window as everything outside a screen sees it, and what a change of its
// shape does: a button that sends asks for its second again.
import { useEffect, useLayoutEffect } from 'react'
import { TEST_HOOKS } from '../lib/hooks'
import { arrangement, chooseLayout } from '../lib/layout'
import { screenMoved } from '../lib/orderSheet'
import { ui } from '../lib/state'
import { useStore } from '../lib/store'
import { useWindowShape, windowShape } from './reserve'

export function Window() {
  const shape = useWindowShape()
  const fullscreen = useStore(ui, (s) => s.chartFullscreen)
  useLayoutEffect(() => windowShape.set(shape), [shape])
  const layout = chooseLayout(shape)
  useEffect(() => screenMoved, arrangement(layout, shape, fullscreen))
  if (!TEST_HOOKS) return null
  const mode = fullscreen ? 'fullscreen' : layout.mode === 'split' ? `split-${layout.axis}` : layout.mode === 'desk' ? `desk-${layout.columns}` : 'compact'
  return (
    <button type="button" data-testid="layout-mode" style={{ position: 'absolute', left: 0, bottom: 0, width: 2, height: 2, opacity: 0.02, fontSize: 1 }}>
      {mode}
    </button>
  )
}

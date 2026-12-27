import { nameOf } from '@tasty-desk/core/symbols'
import type { Instrument } from '@tasty-desk/core/types'
import { useMemo } from 'react'
import { chooseLayout, clearIn, type LayoutInput, type Rect } from '../lib/layout'
import { LiveChart } from './LiveChart'

// The stream belongs to this review. A request never changes the chart, tab,
// draft or account the owner returns to. Keep the plot clear of the whole review.
export function ApprovalChart({ shape, instrument, height, panel }: { shape: LayoutInput; instrument?: Instrument; height: number; panel?: Rect }) {
  const { bounds, clear } = useMemo(() => {
    const layout = chooseLayout(shape)
    const bounds = layout.mode === 'split' ? layout.first : { x: 0, y: 0, width: shape.width, height: shape.height }
    const clear = clearIn(bounds, shape, shape.insets, panel)
    clear.top += 36
    if (!panel) clear.bottom += height + 8
    return { bounds, clear }
  }, [shape, height, panel])
  return (
    <div className="ground" style={{ position: 'absolute', top: 0, bottom: 0, left: 0, right: 0 }}>
      {instrument && bounds.height > clear.top + clear.bottom + 70 ? (
        <div style={{ position: 'relative', width: bounds.width, height: bounds.height }}>
          <LiveChart instrument={instrument} clear={clear} testID="approval-chart" />
          <span className="strong" style={{ position: 'absolute', top: clear.top - 28, left: clear.left + 16, fontSize: 16 }}>
            {nameOf(instrument.symbol, instrument.instrumentType)} 5m
          </span>
        </div>
      ) : null}
    </div>
  )
}

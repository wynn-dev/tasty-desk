// A few things to do with what was just touched on the chart, on glass beside
// it: above a held price, so the thumb never covers it, below a name at the top.
import * as UI from 'one/ui'
import { barText, useTextScale } from '../lib/textScale'
import type { Insets } from '../lib/layout'
import { Sign, type SignName } from './Sign'

export interface RowItem {
  id: string
  label: string
  icon: SignName
  danger?: boolean
  onClick: () => void
}

export const PART = { w: 76, h: 54 }
/** From the line or the name to the glass. */
const AWAY = 16
const EDGE = 8

/** Where it stands: over `at`, or under it where there is no room, all of it within what is clear. */
export function rowPlace(at: { x: number; y: number }, count: number, size: { w: number; h: number }, clear: Insets, text = 1) {
  const height = PART.h * text
  const width = Math.min(count * PART.w * text, size.w - clear.left - clear.right - 2 * EDGE)
  const left = Math.max(clear.left + EDGE, Math.min(at.x - width / 2, size.w - clear.right - EDGE - width))
  const over = at.y - AWAY - height
  const top = over >= clear.top + EDGE ? over : Math.min(at.y + 2 * AWAY, size.h - clear.bottom - EDGE - height)
  return { left, top, width, height }
}

export function GlassRow({ at, items, size, clear, testID }: { at: { x: number; y: number }; items: readonly RowItem[]; size: { w: number; h: number }; clear: Insets; testID: string }) {
  const text = barText(useTextScale())
  return (
    <div className="glassRow" style={rowPlace(at, items.length, size, clear, text)}>
      <UI.Glass className="glassParts" style={{ borderRadius: 24 }} role="toolbar" data-testid={testID}>
        {items.map((i) => (
          <button key={i.id} type="button" className="glassPart" onClick={i.onClick} data-testid={`${testID}-${i.id}`}>
            <Sign name={i.icon} size={19} tone={i.danger ? 'down' : 'text'} />
            <span className={i.danger ? 'down' : undefined}>{i.label}</span>
          </button>
        ))}
      </UI.Glass>
    </div>
  )
}

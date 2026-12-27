// The drawing tools as the bar shows them: the one used last first, a few more
// beside it, and every one in the menu behind them.
import type { DrawingType } from '@tasty-desk/charts'
import type { SignName } from '../app/Sign'
import { TOOL_LABEL } from './chartWords'
import { readJson, writeJson } from './persist'

export const TOOL_GROUPS: readonly { name: string; tools: readonly DrawingType[] }[] = [
  { name: 'Lines', tools: ['trend', 'ray', 'extended', 'arrow', 'channel', 'vline'] },
  { name: 'Levels', tools: ['hline', 'hray'] },
  { name: 'Shapes', tools: ['rect', 'long', 'short'] },
  { name: 'Fibonacci', tools: ['fib-retracement', 'fib-extension'] },
  { name: 'Ranges', tools: ['price-range', 'date-range', 'measure'] },
  { name: 'Notes', tools: ['text'] }
]

export const TOOL_ICON: Record<DrawingType, SignName> = {
  trend: 'line.diagonal',
  ray: 'line.diagonal.arrow',
  extended: 'arrow.up.left.and.arrow.down.right',
  arrow: 'arrow.up.right',
  channel: 'equal',
  vline: 'poweroff',
  hline: 'minus',
  hray: 'arrow.right.to.line',
  rect: 'rectangle',
  long: 'arrow.up.square',
  short: 'arrow.down.square',
  'fib-retracement': 'line.3.horizontal',
  'fib-extension': 'line.3.horizontal.decrease',
  'price-range': 'arrow.up.and.down',
  'date-range': 'arrow.left.and.right',
  measure: 'ruler',
  text: 'character.cursor.ibeam'
}

const QUICK: readonly DrawingType[] = ['trend', 'arrow', 'hline', 'rect', 'fib-retracement', 'text']

/** The ones in the bar: `first`, and the usual ones, each once. */
export const toolSlots = (first: DrawingType): readonly DrawingType[] => [first, ...QUICK.filter((t) => t !== first)].slice(0, QUICK.length)

const KEY = 'td.drawTool'
export function lastTool(): DrawingType {
  const t = readJson<DrawingType>(KEY)
  return t && t in TOOL_LABEL ? t : 'trend'
}
export const usedTool = (t: DrawingType) => writeJson(KEY, t)

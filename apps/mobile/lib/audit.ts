// Test builds only: what on the screen now cannot be read. Pure geometry over
// the boxes app/audit.ts collects, so a device test can check every pose at
// every text size instead of comparing pictures.
import type { Rect } from './layout'

export interface Box extends Rect {
  /** What it says, for the report. */
  name: string
  /** What its panes leave of it (scrolling panes included). */
  clip: Rect
  /** The pane it can be scrolled into view in, per axis. */
  scrollsX: boolean
  scrollsY: boolean
  /** Its text is wider than it is. */
  spills: boolean
  /** The desk, or the sheet it is in: a sheet may lie over the desk, but nothing over its own neighbours. */
  root: number
}

const SLACK = 1.5
const right = (r: Rect) => r.x + r.width
const bottom = (r: Rect) => r.y + r.height
export const meet = (a: Rect, b: Rect): Rect => {
  const x = Math.max(a.x, b.x)
  const y = Math.max(a.y, b.y)
  return { x, y, width: Math.max(0, Math.min(right(a), right(b)) - x), height: Math.max(0, Math.min(bottom(a), bottom(b)) - y) }
}
const some = (r: Rect) => r.width > SLACK && r.height > SLACK

/** One line per fault: cut text, text under the housing or clock, text over other text. */
export function faults(boxes: Box[], covers: readonly Rect[]): string[] {
  const out: string[] = []
  const seen = boxes.map((b) => ({ b, at: meet(b, b.clip) })).filter((v) => some(v.at))
  for (const { b, at } of seen) {
    if (b.spills) out.push(`cut: ${b.name}`)
    else if (!b.scrollsX && at.width < b.width - SLACK) out.push(`cut: ${b.name}`)
    else if (!b.scrollsY && at.height < b.height - SLACK) out.push(`cut below: ${b.name}`)
    if (!b.scrollsY && covers.some((c) => some(meet(at, c)))) out.push(`covered: ${b.name}`)
  }
  seen.forEach((v, i) => {
    for (const w of seen.slice(i + 1)) if (v.b.root === w.b.root && some(meet(v.at, w.at))) out.push(`over each other: ${v.b.name} / ${w.b.name}`)
  })
  return out
}

// Test builds only: collect every piece of text on the screen for lib/audit.ts.
import { faults, meet, type Box } from '../lib/audit'
import type { Rect } from '../lib/layout'

const rectOf = (e: Element): Rect => {
  const r = e.getBoundingClientRect()
  return { x: r.x, y: r.y, width: r.width, height: r.height }
}

export function auditScreen(covers: readonly Rect[]): string[] {
  const boxes: Box[] = []
  const walk = (e: Element, clip: Rect, scrollsX: boolean, scrollsY: boolean, root: number): void => {
    if (e.hasAttribute('aria-hidden') || e.getAttribute('data-audit') === 'skip') return
    const s = getComputedStyle(e)
    if (s.display === 'none' || s.visibility === 'hidden' || Number(s.opacity) === 0) return
    const at = rectOf(e)
    // a text field has no list of children at all; words are children of their own here
    const all = Array.from((e.children as Iterable<Element> | undefined) ?? [])
    const kids = all.filter((c) => c.tagName !== '#TEXT')
    const words = all.filter((c) => c.tagName === '#TEXT').map((c) => c.textContent).join('').trim()
    if (words) boxes.push({ ...at, name: `"${words.slice(0, 40)}"`, clip, scrollsX, scrollsY, spills: e.scrollWidth > e.clientWidth + 1, root })
    const x = s.overflowX !== 'visible'
    const y = s.overflowY !== 'visible'
    const inner = x || y || e.tagName === '' ? meet(clip, at) : clip
    // a UI.Scroll has no tag and says nothing of its overflow
    const native = e.tagName === ''
    const byX = s.overflowX === 'auto' || s.overflowX === 'scroll' || (native && e.scrollWidth > e.clientWidth + 1)
    const byY = s.overflowY === 'auto' || s.overflowY === 'scroll' || (native && e.scrollHeight > e.clientHeight + 1)
    for (const c of kids) walk(c, inner, scrollsX || byX, scrollsY || byY, root)
  }
  // the desk and each open sheet
  Array.from(document.querySelectorAll('.td')).forEach((e, i) => walk(e, { x: 0, y: 0, width: innerWidth, height: innerHeight }, false, false, i))
  if (!boxes.length) return ['nothing on the screen']
  return faults(boxes, covers)
}

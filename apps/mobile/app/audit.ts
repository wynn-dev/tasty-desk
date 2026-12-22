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
    // a text field has no list of children at all
    const kids = Array.from((e.children as Iterable<Element> | undefined) ?? [])
    // text of its own, not only its children's
    const words = (e.textContent ?? '').trim()
    if (words && words.length > kids.reduce((n, c) => n + (c.textContent ?? '').length, 0)) boxes.push({ ...at, name: `"${words.slice(0, 40)}"`, clip, scrollsX, scrollsY, spills: e.scrollWidth > e.clientWidth + 1, root })
    const x = s.overflowX !== 'visible'
    const y = s.overflowY !== 'visible'
    const inner = x || y ? meet(clip, at) : clip
    for (const c of kids) walk(c, inner, scrollsX || s.overflowX === 'auto' || s.overflowX === 'scroll', scrollsY || s.overflowY === 'auto' || s.overflowY === 'scroll', root)
  }
  const t = document.querySelectorAll('.td')
  const w = document.querySelectorAll('[data-testid="open-settings"]')
  console.log('DUMP', t.length, w.length, document.querySelectorAll('div').length, document.body?.children?.length, w[0]?.closest('.td')?.className, w[0]?.parentElement?.className)
  // the desk and each open sheet
  Array.from(document.querySelectorAll('.td')).forEach((e, i) => walk(e, { x: 0, y: 0, width: innerWidth, height: innerHeight }, false, false, i))
  if (!boxes.length) return ['nothing on the screen']
  return faults(boxes, covers)
}

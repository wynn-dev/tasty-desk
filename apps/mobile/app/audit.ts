// Test builds only: collect every piece of text on the screen for lib/audit.ts.
import { faults, meet, type Box } from '../lib/audit'
import type { LayoutInput, Rect } from '../lib/layout'

const rectOf = (e: Element): Rect => {
  const r = e.getBoundingClientRect()
  return { x: r.x, y: r.y, width: r.width, height: r.height }
}

/** `shape`: the window, or the pose forced on it, which stands at its bottom and may be wider. */
export function auditScreen(shape: LayoutInput): string[] {
  const above = Math.max(0, innerHeight - shape.height)
  const screen = { x: 0, y: above, width: Math.max(innerWidth, shape.width), height: shape.height }
  const boxes: Box[] = []
  const walk = (e: Element, clip: Rect, scrollsX: boolean, scrollsY: boolean, root: number): void => {
    if (e.hasAttribute('aria-hidden') || e.getAttribute('data-audit') === 'skip' || e.getAttribute('data-testid') === 'layout-mode') return
    const s = getComputedStyle(e)
    if (s.display === 'none' || s.visibility === 'hidden' || Number(s.opacity) === 0) return
    const at = rectOf(e)
    // a text field has no list of children at all; words are children of their own here
    const all = Array.from((e.children as Iterable<Element> | undefined) ?? [])
    const kids = all.filter((c) => c.tagName !== '#TEXT')
    const words = all.filter((c) => c.tagName === '#TEXT').map((c) => c.textContent).join('').trim()
    if (words) {
      // spans inside it are one text with it
      boxes.push({ ...at, name: `"${words.slice(0, 40)}"`, clip, scrollsX, scrollsY, spills: e.scrollWidth > e.clientWidth + 1, root })
      return
    }
    const x = s.overflowX !== 'visible'
    const y = s.overflowY !== 'visible'
    // a pose forced wider than the window reaches past the app's own edge
    const past = shape.width > innerWidth && /\btd\b/.test(String((e as HTMLElement).className ?? ''))
    const inner = (x || y || e.tagName === '') && !past ? meet(clip, at) : clip
    // a UI.Scroll has no tag and says nothing of its overflow
    const native = e.tagName === ''
    const byX = s.overflowX === 'auto' || s.overflowX === 'scroll' || (native && e.scrollWidth > e.clientWidth + 1)
    const byY = /\bscroll\b/.test(String((e as HTMLElement).className ?? '')) || s.overflowY === 'auto' || s.overflowY === 'scroll' || (native && e.scrollHeight > e.clientHeight + 1)
    // what sticks to the end of a scrolling form lies over the rest of it, as a sheet does
    const layer = s.position === 'sticky' ? root + 0.5 : root
    for (const c of kids) walk(c, inner, scrollsX || byX, scrollsY || byY, layer)
  }
  // the desk and each open sheet
  Array.from(document.querySelectorAll('.td')).forEach((e, i) => walk(e, screen, false, false, i))
  if (!boxes.length) return ['nothing on the screen']
  // the home indicator, as wide as iOS draws it
  const home = shape.insets.bottom ? [{ x: shape.width / 2 - 88, y: shape.height - 15, width: 176, height: 10 }] : []
  return faults(
    boxes,
    [...shape.occlusions, ...home].map((o) => ({ ...o, y: o.y + above }))
  )
}

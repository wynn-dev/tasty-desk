// Test builds only: collect every piece of text on the screen for lib/audit.ts.
import { faults, meet, type Box } from '../lib/audit'
import type { LayoutInput, Rect } from '../lib/layout'
import { ui } from '../lib/state'

const rectOf = (e: Element): Rect => {
  const r = e.getBoundingClientRect()
  return { x: r.x, y: r.y, width: r.width, height: r.height }
}

/** The tab a page or a title in the navigation bar is of. */
const tabOf = (e: Element): string | undefined => {
  const said = String((e as HTMLElement).className ?? '')
  if (/\bpfTitle\b/.test(said)) return 'portfolio'
  if (/\boptHead\b/.test(said)) return 'options'
  return /^page-(.+)$/.exec(e.getAttribute('data-testid') ?? '')?.[1]
}

/** `shape`: the window, or the pose forced on it, which stands at its bottom and may be wider. */
export function auditScreen(shape: LayoutInput): string[] {
  const above = Math.max(0, innerHeight - shape.height)
  const screen = { x: 0, y: above, width: Math.max(innerWidth, shape.width), height: shape.height }
  // a pose forced wider than the window runs on past its edge: what ends at that edge is not cut there
  const wide = shape.width > innerWidth
  const onward = (r: Rect): Rect => (wide && r.x + r.width >= innerWidth - 1 ? { ...r, width: Math.max(r.width, screen.width - r.x) } : r)
  const boxes: Box[] = []
  const up = ui.get().tab
  const walk = (e: Element, clip: Rect, scrollsX: boolean, scrollsY: boolean, root: number): void => {
    if (e.hasAttribute('aria-hidden') || e.getAttribute('data-audit') === 'skip' || e.getAttribute('data-testid') === 'layout-mode') return
    // a tab that is not up stands still: it cannot say so itself
    if ((tabOf(e) ?? up) !== up) return
    const s = getComputedStyle(e)
    if (s.display === 'none' || s.visibility === 'hidden' || Number(s.opacity) === 0) return
    const at = rectOf(e)
    // a text field has no list of children at all; words are children of their own here
    const all = Array.from((e.children as Iterable<Element> | undefined) ?? [])
    const kids = all.filter((c) => c.tagName !== '#TEXT')
    const words = all.filter((c) => c.tagName === '#TEXT').map((c) => c.textContent).join('').trim()
    if (words) {
      // spans inside it are one text with it
      boxes.push({ ...at, name: `"${words.slice(0, 40)}" at ${[at.x, at.y - above, at.width, at.height].map(Math.round).join(' ')}`, clip, scrollsX, scrollsY, spills: e.scrollWidth > e.clientWidth + 1, root })
      return
    }
    const x = s.overflowX !== 'visible'
    const y = s.overflowY !== 'visible'
    const inner = x || y || e.tagName === '' ? meet(clip, onward(at)) : clip
    // a UI.Scroll has no tag and says nothing of its overflow
    const native = e.tagName === ''
    const byX = s.overflowX === 'auto' || s.overflowX === 'scroll' || (native && e.scrollWidth > e.clientWidth + 1)
    const byY = /\bscroll\b/.test(String((e as HTMLElement).className ?? '')) || s.overflowY === 'auto' || s.overflowY === 'scroll' || (native && e.scrollHeight > e.clientHeight + 1)
    // what sticks to the end of a scrolling form lies over the rest of it, as a sheet does
    const layer = s.position === 'sticky' ? root + 0.5 : root
    for (const c of kids) walk(c, inner, scrollsX || byX, scrollsY || byY, layer)
  }
  // The desk and each open sheet. iOS does not say where a sheet stands: its
  // content is given beside the window. So it is read within its own edges.
  const sheets = new Set<number>()
  Array.from(document.querySelectorAll('.td')).forEach((e, i) => {
    const sheet = /\bsheetBody\b/.test(String((e as HTMLElement).className ?? ''))
    if (sheet && e.getAttribute('data-audit') !== 'skip') sheets.add(i)
    walk(e, sheet ? rectOf(e) : screen, false, false, i)
  })
  if (!boxes.length) return ['nothing on the screen']
  // the home indicator, as wide as iOS draws it
  const home = shape.insets.bottom ? [{ x: shape.width / 2 - 88, y: shape.height - 15, width: 176, height: 10 }] : []
  const covers = [...shape.occlusions, ...home].map((o) => ({ ...o, y: o.y + above }))
  // an open sheet of which nothing was read was not checked
  const unread = [...sheets].filter((i) => !boxes.some((b) => Math.floor(b.root) === i && meet(b, b.clip).height > 0 && meet(b, b.clip).width > 0))
  const inSheet = (b: Box) => sheets.has(Math.floor(b.root))
  return [...faults(boxes.filter((b) => !inSheet(b)), covers), ...faults(boxes.filter(inSheet), []), ...unread.map(() => 'nothing read in an open sheet')]
}

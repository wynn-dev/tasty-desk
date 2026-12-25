import type { DockviewApi } from 'dockview-react'
import type { PanelPlace, PlacedPanel } from '@shared/desk'
import type { PanelKind } from '@shared/types'

type Panel = DockviewApi['panels'][number]
type Group = DockviewApi['groups'][number]
type Beside = NonNullable<PanelPlace['beside']>

/** the gap between groups is a few px, and no group is narrower than this */
const near = (a: number, b: number) => Math.abs(a - b) < 20

/** Where `g` stands: beside a group as long as the side they share, else at a side of the desk, else beside any group it touches. */
function besideOf(g: Group, all: Group[]): Beside | undefined {
  const r = g.element.getBoundingClientRect()
  const others = all.filter((o) => o !== g).map((o) => ({ group: o.id, r: o.element.getBoundingClientRect() }))
  const sides: { side: Beside['side']; touches: (o: DOMRect) => boolean; along: ['top', 'bottom'] | ['left', 'right']; edge: 'left' | 'right' | 'top' | 'bottom' }[] = [
    { side: 'right', touches: (o) => near(o.right, r.left), along: ['top', 'bottom'], edge: 'right' },
    { side: 'left', touches: (o) => near(o.left, r.right), along: ['top', 'bottom'], edge: 'left' },
    { side: 'below', touches: (o) => near(o.bottom, r.top), along: ['left', 'right'], edge: 'bottom' },
    { side: 'above', touches: (o) => near(o.top, r.bottom), along: ['left', 'right'], edge: 'top' }
  ]
  for (const s of sides) for (const o of others) if (s.touches(o.r) && s.along.every((e) => near(o.r[e], r[e]))) return { group: o.group, side: s.side }
  const whole = (e: 'left' | 'right' | 'top' | 'bottom') => (e === 'left' || e === 'top' ? Math.min : Math.max)(...[r, ...others.map((o) => o.r)].map((x) => x[e]))
  for (const s of sides) if (others.length && near(r[s.edge], whole(s.edge)) && s.along.every((e) => near(r[e], whole(e)))) return { side: s.side }
  for (const s of sides) for (const o of others) if (s.touches(o.r) && o.r[s.along[0]] < r[s.along[1]] && o.r[s.along[1]] > r[s.along[0]]) return { group: o.group, side: s.side }
  return undefined
}

export function placeOf(api: DockviewApi, panel: Panel): PanelPlace {
  const g = panel.group
  const docked = api.groups.filter((o) => o.api.location.type === 'grid')
  return { group: g.id, index: g.panels.indexOf(panel), beside: docked.includes(g) ? besideOf(g, docked) : undefined, width: g.width, height: g.height }
}

export function placed(panel: Panel, place?: PanelPlace): PlacedPanel {
  return { id: panel.id, seed: { component: panel.api.component as PanelKind, title: panel.title, params: { ...panel.params } }, place }
}

/** Panels that leave this window for another: they were not closed. */
const moved = new WeakSet<Panel>()
export function closeMoved(panel: Panel) {
  moved.add(panel)
  panel.api.close()
}

/** Tells of every tab closed here, with the place it had. */
export function watchClosed(api: DockviewApi, closed: (panel: PlacedPanel, last: boolean) => void) {
  const places = new Map<string, PanelPlace>()
  api.onWillMutateLayout(() => {
    // While one group fills the window the others have no place of their own: they keep the one they had.
    const full = api.hasMaximizedGroup()
    for (const p of api.panels) {
      const had = places.get(p.id)
      if (!full) places.set(p.id, placeOf(api, p))
      else places.set(p.id, { ...(had?.group === p.group.id ? had : undefined), group: p.group.id, index: p.group.panels.indexOf(p) })
    }
  })
  let loading = false
  api.onWillMutateLayout((e) => (loading = e.kind === 'load' || e.kind === 'clear'))
  api.onDidRemovePanel((p) => {
    // docking the screens lays out the desk again
    if (!loading && !moved.has(p)) closed(placed(p, places.get(p.id)), api.panels.length === 0)
    places.delete(p.id)
  })
}

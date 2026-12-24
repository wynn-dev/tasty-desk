import type { DockviewApi, SerializedDockview } from 'dockview-react'

interface Group {
  views: string[]
  activeView?: string
}

/** Every group of a layout, docked and floating. */
function groupsOf(node: unknown): Group[] {
  if (!node || typeof node !== 'object') return []
  if (Array.isArray((node as Group).views)) return [node as Group]
  return Object.values(node).flatMap(groupsOf)
}

/**
 * `saved` for a window that shows `now`: panels go back to their places, and
 * those closed since come back. A panel that is still open keeps what it shows,
 * and an order ticket stays open also where `saved` has none: it may hold an
 * order being typed, reviewed or sent.
 */
export function withOpenPanels(saved: SerializedDockview, now: SerializedDockview): SerializedDockview {
  const next = structuredClone(saved)
  const groups = groupsOf([next.grid, next.floatingGroups])
  for (const [id, panel] of Object.entries(now.panels)) {
    if (!next.panels[id]) {
      if (panel.contentComponent !== 'ticket') continue
      // It takes the place of a ticket closed since, else it is the front tab of the first group.
      const closed = Object.keys(next.panels).find((x) => next.panels[x].contentComponent === 'ticket' && !now.panels[x])
      if (closed) {
        delete next.panels[closed]
        for (const g of groups) {
          g.views = g.views.map((x) => (x === closed ? id : x))
          if (g.activeView === closed) g.activeView = id
        }
      } else {
        groups[0].views.push(id)
        groups[0].activeView = id
      }
    }
    next.panels[id] = panel
  }
  return next
}

/** Back to a saved layout, without closing or restarting the panels that stay. */
export function returnTo(api: DockviewApi, saved: SerializedDockview) {
  // a window left without any panel has no layout to go back to
  if (!Object.keys(saved.panels).length) return
  const focused = document.activeElement
  api.fromJSON(withOpenPanels(saved, api.toJSON()), { reuseExistingPanels: true })
  // Panels that move lose the focus: whoever is typing goes on in the same field.
  if (focused instanceof HTMLElement && focused.isConnected) focused.focus()
}

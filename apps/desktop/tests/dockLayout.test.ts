import type { SerializedDockview } from 'dockview-react'
import { describe, expect, it } from 'vitest'
import { withOpenPanels } from '../src/renderer/src/dockLayout'

/** A layout of these groups side by side; a panel is named by its kind, a dash and a number. */
const layout = (groups: string[][], params: object = {}) =>
  ({
    grid: { root: { type: 'branch', data: groups.map((views, n) => ({ type: 'leaf', data: { id: `${n}`, views, activeView: views[0] } })) } },
    panels: Object.fromEntries(groups.flat().map((id) => [id, { id, contentComponent: id.split('-')[0], params }]))
  }) as unknown as SerializedDockview
const groups = (l: SerializedDockview) => (l.grid.root.data as { data: { views: string[]; activeView: string } }[]).map((g) => [g.data.activeView, ...g.data.views])

describe('returning to a saved dock layout', () => {
  it('opens what was closed since, closes what was added, and leaves open panels what they show', () => {
    const saved = layout([['watchlist-1'], ['chart-1'], ['ticket-1']], { link: 'red' })
    const next = withOpenPanels(saved, layout([['chart-1', 'account-1'], ['ticket-1']], { link: 'none' }))
    expect(groups(next)).toEqual(groups(saved))
    expect(Object.keys(next.panels).sort()).toEqual(['chart-1', 'ticket-1', 'watchlist-1'])
    for (const id of ['chart-1', 'ticket-1']) expect(next.panels[id].params).toEqual({ link: 'none' })
    expect(next.panels['watchlist-1'].params).toEqual({ link: 'red' })
  })

  it('puts a ticket opened since in the place of the one closed', () => {
    const next = withOpenPanels(layout([['chart-1'], ['ticket-1', 'orders-1']]), layout([['chart-1', 'ticket-2']]))
    expect(groups(next)).toEqual([['chart-1', 'chart-1'], ['ticket-2', 'ticket-2', 'orders-1']])
    expect(Object.keys(next.panels).sort()).toEqual(['chart-1', 'orders-1', 'ticket-2'])
  })

  it('never closes a ticket: every one the layout has no place for stays, in sight', () => {
    const next = withOpenPanels(layout([['chain-1'], ['ticket-1']]), layout([['ticket-1'], ['ticket-2']]))
    expect(groups(next)).toEqual([['ticket-2', 'chain-1', 'ticket-2'], ['ticket-1', 'ticket-1']])
    expect(Object.keys(next.panels).sort()).toEqual(['chain-1', 'ticket-1', 'ticket-2'])
  })
})

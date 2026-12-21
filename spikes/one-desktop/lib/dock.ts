/**
 * TWS-style docking model, built for this spike (One has no docking component).
 *
 * Each window ("desk") owns a layout tree of splits and tab groups. All windows of a
 * One app share one JS context, so moving a panel between windows is just an edit of
 * two trees in this module; no IPC or serialization, unlike Electron.
 */
import { useSyncExternalStore } from 'react'

export type PanelKind = 'watchlist' | 'chain' | 'chart' | 'timesales' | 'positions' | 'orders' | 'ticket'
export interface Panel {
  id: string
  kind: PanelKind
  symbol?: string
  /** chart interval in seconds */
  period?: number
}
export type Dir = 'row' | 'col'
export type DockNode =
  | { type: 'split'; id: string; dir: Dir; children: DockNode[]; sizes: number[] }
  | { type: 'tabs'; id: string; panels: string[]; active: string }
export type Zone = 'center' | 'left' | 'right' | 'top' | 'bottom'

let nextId = 1
const uid = (p: string) => `${p}${nextId++}`

export const panels = new Map<string, Panel>()
const desks = new Map<string, DockNode | null>()
const listeners = new Set<() => void>()
let version = 0
function emit() {
  version++
  for (const l of listeners) l()
}

export function panel(kind: PanelKind, extra: Partial<Panel> = {}): string {
  const id = uid('p')
  panels.set(id, { id, kind, ...extra })
  return id
}
export const tabs = (...ids: string[]): DockNode => ({ type: 'tabs', id: uid('g'), panels: ids, active: ids[0]! })
export const split = (dir: Dir, children: DockNode[], sizes?: number[]): DockNode => ({
  type: 'split',
  id: uid('s'),
  dir,
  children,
  sizes: sizes ?? children.map(() => 1 / children.length)
})

export function setDesk(id: string, root: DockNode | null) {
  desks.set(id, root)
  emit()
}
export function getDesk(id: string) {
  return desks.get(id) ?? null
}
export function deskIds() {
  return [...desks.keys()]
}

const subscribe = (cb: () => void) => {
  listeners.add(cb)
  return () => {
    listeners.delete(cb)
  }
}

/**
 * The desk's layout tree. The tree is immutable, so it is itself the store snapshot.
 * (Returning `desks.get(id)` from render after subscribing to a version counter does
 * not work in One: the compiled component reuses the earlier read for the same `id`.)
 */
export function useDesk(id: string): DockNode | null {
  return useSyncExternalStore(subscribe, () => desks.get(id) ?? null)
}

// ---------------------------------------------------------------- tree edits (immutable)

function map(node: DockNode, f: (n: DockNode) => DockNode | null): DockNode | null {
  const n = f(node)
  if (!n || n.type === 'tabs') return n
  const kids: DockNode[] = []
  const sizes: number[] = []
  n.children.forEach((c, i) => {
    const m = map(c, f)
    if (m) {
      kids.push(m)
      sizes.push(n.sizes[i]!)
    }
  })
  if (!kids.length) return null
  if (kids.length === 1) return kids[0]!
  const sum = sizes.reduce((a, b) => a + b, 0)
  return { ...n, children: kids, sizes: sizes.map((s) => s / sum) }
}

/** Remove a panel wherever it is; empty groups and one-child splits collapse. */
function without(root: DockNode | null, pid: string): DockNode | null {
  if (!root) return null
  return map(root, (n) => {
    if (n.type !== 'tabs' || !n.panels.includes(pid)) return n
    const rest = n.panels.filter((p) => p !== pid)
    if (!rest.length) return null
    return { ...n, panels: rest, active: n.active === pid ? rest[0]! : n.active }
  })
}

export function findDeskOf(pid: string): string | undefined {
  for (const [id, root] of desks) {
    let hit = false
    if (root)
      map(root, (n) => {
        if (n.type === 'tabs' && n.panels.includes(pid)) hit = true
        return n
      })
    if (hit) return id
  }
  return undefined
}

export function activate(deskId: string, groupId: string, pid: string) {
  const root = desks.get(deskId)
  if (!root) return
  desks.set(deskId, map(root, (n) => (n.type === 'tabs' && n.id === groupId ? { ...n, active: pid } : n)))
  emit()
}

export function resize(deskId: string, splitId: string, sizes: number[]) {
  const root = desks.get(deskId)
  if (!root) return
  desks.set(deskId, map(root, (n) => (n.type === 'split' && n.id === splitId ? { ...n, sizes } : n)))
  emit()
}

/** Dock `pid` into `groupId` of `deskId`: center = add as tab, edges = split. */
export function dock(pid: string, deskId: string, groupId: string, zone: Zone) {
  for (const id of desks.keys()) desks.set(id, without(desks.get(id) ?? null, pid))
  let root = desks.get(deskId) ?? null
  if (!root) root = tabs(pid)
  else
    root = map(root, (n) => {
      if (n.id !== groupId || n.type !== 'tabs') return n
      if (zone === 'center') return { ...n, panels: [...n.panels, pid], active: pid }
      const dir: Dir = zone === 'left' || zone === 'right' ? 'row' : 'col'
      const fresh = tabs(pid)
      const first = zone === 'left' || zone === 'top'
      return split(dir, first ? [fresh, n] : [n, fresh], first ? [0.35, 0.65] : [0.65, 0.35])
    })
  desks.set(deskId, root)
  emit()
}

export function closePanel(pid: string) {
  for (const id of desks.keys()) desks.set(id, without(desks.get(id) ?? null, pid))
  panels.delete(pid)
  emit()
}

/** Move a panel into a fresh desk of its own (the caller opens the window). */
export function detach(pid: string): string {
  const deskId = uid('pop')
  for (const id of desks.keys()) desks.set(id, without(desks.get(id) ?? null, pid))
  desks.set(deskId, tabs(pid))
  emit()
  return deskId
}

/** A pop-out window closed: send its panels back to `home`. */
export function returnDesk(deskId: string, home: string) {
  const root = desks.get(deskId)
  desks.delete(deskId)
  if (!root) return emit()
  const ids: string[] = []
  map(root, (n) => {
    if (n.type === 'tabs') ids.push(...n.panels)
    return n
  })
  let target = desks.get(home) ?? null
  if (!target) target = tabs(...ids)
  else {
    let first: string | null = null
    map(target, (n) => {
      if (!first && n.type === 'tabs') first = n.id
      return n
    })
    target = map(target, (n) => (n.id === first && n.type === 'tabs' ? { ...n, panels: [...n.panels, ...ids], active: ids[0] ?? n.active } : n))
  }
  desks.set(home, target)
  emit()
}

export function serialize() {
  return JSON.stringify({ desks: Object.fromEntries(desks), panels: Object.fromEntries(panels) })
}

export const titles: Record<PanelKind, string> = {
  watchlist: 'Watchlist',
  chain: 'Chain',
  chart: 'Chart',
  timesales: 'Time & Sales',
  positions: 'Positions',
  orders: 'Orders',
  ticket: 'Ticket'
}
export function panelTitle(p: Panel) {
  const iv = p.period ? (p.period >= 60 ? `${p.period / 60}m` : `${p.period}s`) : ''
  return [titles[p.kind], p.symbol, iv].filter(Boolean).join(' · ')
}

// ---------------------------------------------------------------- the bench workload

/** Scaling test: desk `id` gets fresh panels in the layout of bench desk 1 (odd) or 2 (even). */
export function seedCopyDesk(id: string, n: number) {
  if (n % 2 === 1)
    setDesk(id, split('row', [tabs(panel('watchlist')), tabs(panel('chain', { symbol: 'SPY' })), tabs(panel('chart', { symbol: 'SPY', period: 60 })), tabs(panel('timesales', { symbol: 'SPY' }))]))
  else
    setDesk(id, split('row', [tabs(panel('chain', { symbol: 'QQQ' })), tabs(panel('chart', { symbol: 'QQQ', period: 300 })), tabs(panel('positions')), tabs(panel('orders')), tabs(panel('ticket', { symbol: 'QQQ' }))]))
}

/** Docking showcase: nested splits, a tab group, and one panel to pop out on launch. */
export function seedDemoDesk(): string {
  const wl = panel('watchlist')
  const c1 = panel('chart', { symbol: 'SPY', period: 60 })
  const ch1 = panel('chain', { symbol: 'SPY' })
  const ts = panel('timesales', { symbol: 'SPY' })
  const pos = panel('positions')
  const ord = panel('orders')
  const tk = panel('ticket', { symbol: 'SPY' })
  setDesk('w1', split('row', [tabs(wl), split('col', [tabs(c1, ch1), split('row', [tabs(pos, ord), tabs(ts)], [0.6, 0.4])], [0.62, 0.38]), tabs(tk)], [0.26, 0.5, 0.24]))
  return ord
}

let seeded = false
export function seedBenchDesks() {
  if (seeded) return
  seeded = true
  // window 1: watchlist + SPY chain ±40 + SPY 1m chart + T&S
  const wl = panel('watchlist')
  const ch1 = panel('chain', { symbol: 'SPY' })
  const c1 = panel('chart', { symbol: 'SPY', period: 60 })
  const ts = panel('timesales', { symbol: 'SPY' })
  // Same arrangement as the Electron bench (App.tsx seedDefault fallback): every panel
  // in its own column, all visible, so both apps render the same rows.
  setDesk('w1', split('row', [tabs(wl), tabs(ch1), tabs(c1), tabs(ts)]))
  // window 2: QQQ chain ±40 + QQQ 5m chart + positions + orders + ticket
  const ch2 = panel('chain', { symbol: 'QQQ' })
  const c2 = panel('chart', { symbol: 'QQQ', period: 300 })
  const pos = panel('positions')
  const ord = panel('orders')
  const tk = panel('ticket', { symbol: 'QQQ' })
  setDesk('w2', split('row', [tabs(ch2), tabs(c2), tabs(pos), tabs(ord), tabs(tk)]))
}

/** Add a panel to a desk's first tab group (⌘1–⌘7). */
export function addPanel(deskId: string, kind: PanelKind, extra: Partial<Panel> = {}) {
  const pid = panel(kind, extra)
  let first: string | null = null
  const root = desks.get(deskId)
  if (root)
    map(root, (n) => {
      if (!first && n.type === 'tabs') first = n.id
      return n
    })
  dock(pid, deskId, first ?? '', 'center')
  return pid
}

/** The active panel of a desk's first group (for "pop out active panel"). */
export function activePanel(deskId: string): string | null {
  let out: string | null = null
  const root = desks.get(deskId)
  if (root)
    map(root, (n) => {
      if (!out && n.type === 'tabs') out = n.active
      return n
    })
  return out
}

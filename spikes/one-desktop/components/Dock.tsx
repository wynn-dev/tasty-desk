/**
 * Docking prototype: splits with draggable sashes, tab groups, drag a tab onto another
 * group's center (stack) or edge (split), drag it out of the window (or ⧉) to pop it
 * into a new window. Built from plain elements + pointer events; One has no dock widget.
 */
import { openWindow } from 'one/desktop'
import { createContext, memo, useContext, useRef, useSyncExternalStore, type ReactNode } from 'react'
import { activate, closePanel, detach, dock, panels, panelTitle, resize, useDesk, type DockNode, type Zone } from '../lib/dock'
import { Chart } from './panels/Chart'
import { OptionChain } from './panels/OptionChain'
import { Orders, Positions, Ticket, TimeSales } from './panels/Blotter'
import { Watchlist } from './panels/Watchlist'

type El = HTMLDivElement
interface Ctx {
  deskId: string
  groups: Map<string, El>
  root: { current: El | null }
  frame: { current: El | null }
}
const DockCtx = createContext<Ctx | null>(null)

// ---------------------------------------------------------------- drag state (outside React so moves don't re-render the tree)

interface Drop {
  groupId: string
  zone: Zone
  rect: { left: number; top: number; width: number; height: number }
}
interface Drag {
  pid: string
  /** pointer, relative to the dock root (computed in the handler, not during render) */
  x: number
  y: number
  drop: Drop | null
  outside: boolean
}
let drag: Drag | null = null
const dragListeners = new Set<() => void>()
function setDrag(d: Drag | null) {
  drag = d
  for (const l of dragListeners) l()
}
function useDrag() {
  return useSyncExternalStore(
    (cb) => {
      dragListeners.add(cb)
      return () => dragListeners.delete(cb)
    },
    () => drag
  )
}

type Box = { left: number; top: number; width: number; height: number }
interface Geometry {
  frame: Box | null
  root: Box | null
  groups: [string, Box][]
}
/** Snapshot of the dock's geometry, taken once when a tab is pressed (not on every move). */
function measure(ctx: Ctx): Geometry {
  return {
    frame: ctx.frame.current?.getBoundingClientRect() ?? null,
    root: ctx.root.current?.getBoundingClientRect() ?? null,
    groups: [...ctx.groups].map(([id, el]) => [id, el.getBoundingClientRect()])
  }
}

function hitTest(g: Geometry, x: number, y: number): { drop: Drop | null; outside: boolean } {
  const frame = g.frame
  const outside = !!frame && (x < frame.left || y < frame.top || x > frame.left + frame.width || y > frame.top + frame.height)
  const root = g.root
  if (!root || outside) return { drop: null, outside }
  for (const [groupId, r] of g.groups) {
    if (x < r.left || y < r.top || x > r.left + r.width || y > r.top + r.height) continue
    const fx = (x - r.left) / r.width
    const fy = (y - r.top) / r.height
    const edge = Math.min(fx, 1 - fx, fy, 1 - fy)
    let zone: Zone = 'center'
    if (edge < 0.22) zone = edge === fx ? 'left' : edge === 1 - fx ? 'right' : edge === fy ? 'top' : 'bottom'
    const l = r.left - root.left
    const t = r.top - root.top
    const rect =
      zone === 'center' ? { left: l, top: t, width: r.width, height: r.height }
      : zone === 'left' ? { left: l, top: t, width: r.width / 2, height: r.height }
      : zone === 'right' ? { left: l + r.width / 2, top: t, width: r.width / 2, height: r.height }
      : zone === 'top' ? { left: l, top: t, width: r.width, height: r.height / 2 }
      : { left: l, top: t + r.height / 2, width: r.width, height: r.height / 2 }
    return { drop: { groupId, zone, rect }, outside: false }
  }
  return { drop: null, outside: false }
}

/**
 * Pointer capture on the element that got pointerdown. Capture ends by itself on
 * pointerup (as the Pointer Events spec says). Do not call releasePointerCapture in a
 * pointerup handler in One 3.18: it ends the JS turn without an exception try/catch can
 * see, so nothing after it runs (found while wiring tab drops).
 */
function capture(el: El, id: number) {
  try {
    el.setPointerCapture(id)
  } catch {}
}

export function popOut(pid: string) {
  const deskId = detach(pid)
  void openWindow('panel', { desk: deskId }, { presentation: 'window' })
}

// ---------------------------------------------------------------- views

export function Dock({ deskId, frame }: { deskId: string; frame: { current: El | null } }) {
  const root = useDesk(deskId)
  const rootRef = useRef<El | null>(null)
  const ctx = useRef<Ctx>({ deskId, groups: new Map(), root: rootRef, frame }).current
  ctx.deskId = deskId
  return (
    <DockCtx.Provider value={ctx}>
      <div ref={rootRef} className="dock-root">
        {root ? <NodeView node={root} /> : <div style={{ margin: 'auto', color: 'var(--faint)' }}>Empty desk. Add panels with ⌘1–⌘7.</div>}
        <DragOverlay deskId={deskId} />
      </div>
    </DockCtx.Provider>
  )
}

function DragOverlay({ deskId }: { deskId: string }) {
  const d = useDrag()
  const ctx = useContext(DockCtx)!
  if (!d || ctx.deskId !== deskId) return null
  const p = panels.get(d.pid)
  return (
    <>
      {d.drop ? <div className="drop" style={d.drop.rect} /> : null}
      <div className="drag-ghost" style={{ left: d.x + 12, top: d.y + 10 }}>
        {p ? panelTitle(p) : ''}
        {d.outside ? '  ⧉ new window' : ''}
      </div>
    </>
  )
}

const NodeView = memo(function NodeView({ node }: { node: DockNode }): ReactNode {
  return node.type === 'split' ? <SplitView node={node} /> : <GroupView node={node} />
})

function SplitView({ node }: { node: Extract<DockNode, { type: 'split' }> }) {
  const ctx = useContext(DockCtx)!
  const box = useRef<El | null>(null)
  const kids: ReactNode[] = []
  node.children.forEach((c, i) => {
    if (i > 0) kids.push(<Sash key={`sash-${c.id}`} index={i} node={node} box={box} deskId={ctx.deskId} />)
    kids.push(
      <div key={c.id} className="split-child" style={{ flexGrow: node.sizes[i], flexShrink: 1, flexBasis: 0 }}>
        <NodeView node={c} />
      </div>
    )
  })
  return (
    <div ref={box} className={`split split-${node.dir}`}>
      {kids}
    </div>
  )
}

function Sash({ index, node, box, deskId }: { index: number; node: Extract<DockNode, { type: 'split' }>; box: { current: El | null }; deskId: string }) {
  // container geometry, read once per drag (not on every move)
  const geo = useRef<{ start: number; total: number; el: El } | null>(null)
  return (
    <div
      className={`sash sash-${node.dir}`}
      style={{ padding: node.dir === 'row' ? '0 2px' : '2px 0', backgroundClip: 'content-box', margin: node.dir === 'row' ? '0 -2px' : '-2px 0', zIndex: 2 }}
      onPointerDown={(e) => {
        const r = box.current?.getBoundingClientRect()
        if (!r) return
        const el = e.currentTarget as El
        geo.current = node.dir === 'row' ? { start: r.left, total: r.width, el } : { start: r.top, total: r.height, el }
        capture(el, e.pointerId)
      }}
      onPointerMove={(e) => {
        const g = geo.current
        if (!g) return
        const total = g.total
        const pos = (node.dir === 'row' ? e.clientX : e.clientY) - g.start
        const before = node.sizes.slice(0, index - 1).reduce((a, b) => a + b, 0)
        const pair = node.sizes[index - 1]! + node.sizes[index]!
        const min = 60 / total
        const a = Math.max(min, Math.min(pair - min, pos / total - before))
        const sizes = node.sizes.slice()
        sizes[index - 1] = a
        sizes[index] = pair - a
        resize(deskId, node.id, sizes)
      }}
      onPointerUp={() => {
        geo.current = null
      }}
    />
  )
}

function GroupView({ node }: { node: Extract<DockNode, { type: 'tabs' }> }) {
  const ctx = useContext(DockCtx)!
  return (
    <div
      className="group"
      ref={(el) => {
        if (el) ctx.groups.set(node.id, el)
        else ctx.groups.delete(node.id)
      }}
    >
      <div className="tabbar">
        {node.panels.map((pid) => (
          <Tab key={pid} pid={pid} groupId={node.id} active={pid === node.active} />
        ))}
        <div className="tab-actions">
          <button type="button" className="icon-btn" aria-label="Pop out into a new window" onClick={() => popOut(node.active)}>
            ⧉
          </button>
        </div>
      </div>
      <PanelHost pid={node.active} />
    </div>
  )
}

function Tab({ pid, groupId, active }: { pid: string; groupId: string; active: boolean }) {
  const ctx = useContext(DockCtx)!
  const start = useRef<{ x: number; y: number; id: number; el: El; geo: Geometry } | null>(null)
  const p = panels.get(pid)
  return (
    <div
      className={active ? 'tab tab-active' : 'tab'}
      onPointerDown={(e) => {
        const el = e.currentTarget as El
        start.current = { x: e.clientX, y: e.clientY, id: e.pointerId, el, geo: measure(ctx) }
        capture(el, e.pointerId)
      }}
      onPointerMove={(e) => {
        const s = start.current
        if (!s) return
        if (!drag && Math.hypot(e.clientX - s.x, e.clientY - s.y) < 5) return
        const r = s.geo.root
        setDrag({ pid, x: e.clientX - (r?.left ?? 0), y: e.clientY - (r?.top ?? 0), ...hitTest(s.geo, e.clientX, e.clientY) })
      }}
      onPointerUp={() => {
        const s = start.current
        start.current = null
        const d = drag
        if (!s) return
        // Each store update runs in its own task: in One 3.18 a store notification that
        // re-renders synchronously inside a pointer handler ends the handler there (the
        // statements after it never run, and no exception is raised).
        setTimeout(() => {
          if (!d) activate(ctx.deskId, groupId, pid)
          else if (d.outside) popOut(pid)
          else if (d.drop && !(d.drop.groupId === groupId && d.drop.zone === 'center')) dock(pid, ctx.deskId, d.drop.groupId, d.drop.zone)
        }, 0)
        if (d) setTimeout(() => setDrag(null), 0)
      }}
    >
      <span>{p ? panelTitle(p) : pid}</span>
      <span
        className="tab-x"
        onPointerDown={(e) => e.stopPropagation()}
        onClick={(e) => {
          e.stopPropagation()
          closePanel(pid)
        }}
      >
        ×
      </span>
    </div>
  )
}

export const PanelHost = memo(function PanelHost({ pid }: { pid: string }) {
  const p = panels.get(pid)
  if (!p) return null
  switch (p.kind) {
    case 'watchlist':
      return <Watchlist />
    case 'chain':
      return <OptionChain symbol={p.symbol ?? 'SPY'} />
    case 'chart':
      return <Chart symbol={p.symbol ?? 'SPY'} period={p.period ?? 60} />
    case 'timesales':
      return <TimeSales symbol={p.symbol ?? 'SPY'} />
    case 'positions':
      return <Positions />
    case 'orders':
      return <Orders />
    case 'ticket':
      return <Ticket symbol={p.symbol ?? 'QQQ'} />
  }
})

import { flushSync } from 'react-dom'
import { Component, useCallback, useEffect, useRef, useState, type FunctionComponent, type ReactNode } from 'react'
import {
  DockviewReact,
  themeDark,
  type DockviewApi,
  type DockviewReadyEvent,
  type IDockviewPanel,
  type IDockviewHeaderActionsProps,
  type IDockviewPanelProps,
  type SerializedDockview
} from 'dockview-react'
import type { PanelPlace } from '@shared/desk'
import type { DesktopInit } from '@shared/desktop'
import type { PanelKind, PanelSeed } from '@shared/types'
import { setDesk, type Desk } from './actions'
import { tasty } from './api'
import { AccountStrip } from './components/AccountStrip'
import { AgentApprovalPrompt } from './components/AgentApproval'
import { AgentDialog } from './components/AgentDialog'
import { Alerts } from './components/Alerts'
import { Icon, PanelId, PanelLink } from './components/common'
import { ContextMenuHost, openNext, useMenuFallback, type BuildMenu } from './components/ContextMenu'
import { LockScreen } from './components/LockScreen'
import { LookDialog } from './components/LookDialog'
import { ServerDialog } from './components/ServerDialog'
import { ShortcutsDialog } from './components/ShortcutsDialog'
import { StatusBar } from './components/StatusBar'
import { Updates } from './components/Updates'
import { bringForward, covered, deskKeys, goTo, kindOf, leave, runCommand } from './deskKeys'
import { returnTo } from './dockLayout'
import { closeMoved, placeOf, watchClosed } from './panelPlace'
import { Box } from './store/box'
import { lockBox, pickLinked, showOrdersBox, useFreshness, useLinked, useLock, useStatus, useUnsaved, useWatchlists, wasPicked } from './store/app'
import { Account } from './panels/Account'
import { Chart } from './panels/Chart'
import { lastSetup } from './panels/chart/setup'
import { OptionChain } from './panels/OptionChain'
import { Orders } from './panels/Orders'
import { OrderTicket } from './panels/OrderTicket'
import { Positions } from './panels/Positions'
import { TimeSales } from './panels/TimeSales'
import type { BaseParams, PanelProps } from './panels/types'
import { VolSurface } from './panels/VolSurface'
import { Watchlist } from './panels/Watchlist'

/** A fact about this computer, not about one order: over the title bar, dialogs and the lock screen, until a save works. */
function UnsavedNotice() {
  if (!useUnsaved()) return null
  return (
    <div className="unsaved-notice" role="alert">
      <span>
        <b>Not saved: an order action.</b> If you quit now, Tasty Desk loses track of it. Check Orders and free up disk space.
      </span>
    </div>
  )
}

const PANELS: Record<PanelKind, { title: string; component: FunctionComponent<PanelProps<any>> }> = {
  watchlist: { title: 'Watchlist', component: Watchlist },
  positions: { title: 'Positions', component: Positions },
  orders: { title: 'Orders', component: Orders },
  account: { title: 'Account', component: Account },
  ticket: { title: 'Order Ticket', component: OrderTicket },
  chain: { title: 'Option Chain', component: OptionChain },
  chart: { title: 'Chart', component: Chart },
  timesales: { title: 'Time & Sales', component: TimeSales },
  surface: { title: 'Vol Surface', component: VolSurface }
}

/** Keeps one broken panel from blanking the whole window. */
class PanelBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null }
  static getDerivedStateFromError(error: Error) {
    return { error }
  }
  componentDidCatch(error: Error) {
    console.error('panel crashed', error)
  }
  render() {
    if (!this.state.error) return this.props.children
    return (
      <div className="empty">
        <div>
          <p>This panel hit an error: {this.state.error.message}</p>
          <button onClick={() => this.setState({ error: null })}>Reload panel</button>
        </div>
      </div>
    )
  }
}

/** Adapts dockview's panel props to our simpler PanelProps. */
function makeHost(kind: PanelKind): FunctionComponent<IDockviewPanelProps<BaseParams>> {
  const Inner = PANELS[kind].component
  return function Host(props: IDockviewPanelProps<BaseParams>) {
    const [params, setParams] = useState<BaseParams>(() => ({ ...props.params, link: props.params?.link ?? 'red', kind }))
    useEffect(() => {
      const d = props.api.onDidParametersChange((p) => setParams((prev) => ({ ...prev, ...(p as BaseParams) })))
      return () => d.dispose()
    }, [props.api])
    const update = useCallback(
      (p: Partial<BaseParams>) => {
        setParams((prev) => {
          const next = { ...prev, ...p }
          props.api.updateParameters(next)
          return next
        })
      },
      [props.api]
    )
    const setTitle = useCallback((t: string) => props.api.setTitle(t), [props.api])
    return (
      <div data-panel={kind} style={{ display: 'contents' }}>
        <PanelBoundary>
          <PanelId.Provider value={props.api.id}>
            <PanelLink.Provider value={params.link}>
              <Inner params={params} update={update} setTitle={setTitle} />
            </PanelLink.Provider>
          </PanelId.Provider>
        </PanelBoundary>
      </div>
    )
  }
}

const components = Object.fromEntries(Object.keys(PANELS).map((k) => [k, makeHost(k as PanelKind)]))

/** No divider makes a group smaller than this: every panel still shows a symbol and a row in it. */
const GROUP_MIN = { minimumWidth: 160, minimumHeight: 120 }

let panelSeq = 0
const newPanelId = (kind: string) => `${kind}-${Date.now().toString(36)}-${(panelSeq++).toString(36)}`

function addPanel(api: DockviewApi, seed: PanelSeed, position?: Parameters<DockviewApi['addPanel']>[0]['position']) {
  // a panel from another window brings its params, `kind` with them; a chart with none to copy is set up as the last one was
  const fresh = seed.component === 'chart' && !seed.params?.kind ? { setup: lastSetup.current } : undefined
  return api.addPanel({
    id: newPanelId(seed.component),
    component: seed.component,
    title: seed.title ?? PANELS[seed.component].title,
    params: { link: 'red', ...fresh, ...seed.params, kind: seed.component },
    position
  })
}

/**
 * A new panel of this kind as a tab of `group`. A chart starts as a copy of the
 * one beside it: in its group, else the one last in front, with all its settings.
 */
function newPanel(api: DockviewApi, kind: PanelKind, group = api.activeGroup) {
  const charts = kind === 'chart' ? [group?.activePanel, ...(group?.panels ?? []), api.activePanel, ...api.panels].filter((p) => p && kindOf(p) === 'chart') : []
  const beside = charts.find((p) => p!.group === group) ?? charts.find((p) => p!.api.isVisible) ?? charts[0]
  return addPanel(api, { component: kind, params: beside && structuredClone(beside.params) }, group && { referenceGroup: group, direction: 'within' })
}

/** A panel with its settings, where it was if that is still there. */
function putPanel(api: DockviewApi, seed: PanelSeed, place?: PanelPlace) {
  const within = (g: DockviewApi['groups'][number], index?: number) => addPanel(api, seed, { referenceGroup: g, direction: 'within', index })
  const own = api.groups.find((g) => g.id === place?.group)
  if (own) return within(own, Math.min(place!.index, own.panels.length))
  const beside = place?.beside
  const next = api.groups.find((g) => g.id === beside?.group)
  // A group made again keeps its name: the other tabs it had, and what stood beside it, find it by that.
  const id = place?.group
  if (!beside || (beside.group && !next)) return within(api.activeGroup ?? api.addGroup({ id, direction: 'right' }))
  const panel = within(api.addGroup(next ? { id, referenceGroup: next, direction: beside.side } : { id, direction: beside.side }))
  panel.group.api.setSize(beside.side === 'left' || beside.side === 'right' ? { width: place!.width } : { height: place!.height })
  return panel
}

/** Lays out a new window. A desk's panels: side by side, the rest of its width to the middle. Says whether it was the desk. */
function seedDefault(api: DockviewApi, seed: PanelSeed[]): boolean {
  const kinds = seed.map((s) => s.component)
  // Default desk: watchlist | chart | ticket on top, account tabs below.
  if (kinds.join() === 'watchlist,chart,ticket,positions,orders,account') {
    const wl = addPanel(api, seed[0])
    const chart = addPanel(api, seed[1], { referencePanel: wl, direction: 'right' })
    const ticket = addPanel(api, seed[2], { referencePanel: chart, direction: 'right' })
    const pos = addPanel(api, seed[3], { referencePanel: chart, direction: 'below' })
    addPanel(api, seed[4], { referencePanel: pos, direction: 'within' })
    addPanel(api, seed[5], { referencePanel: pos, direction: 'within' })
    pos.api.setActive()
    try {
      wl.group.api.setSize({ width: Math.min(380, Math.round(api.width * 0.28)) })
      ticket.group.api.setSize({ width: Math.min(340, Math.round(api.width * 0.27)) })
      // a chain shows its dates, and a vol surface its curves, from about 280 px: some to spare, as the
      // window can still lose a menu bar's height; a low window keeps more for the chart
      pos.group.api.setSize({ height: Math.round(Math.max(Math.min(300, api.height * 0.47), api.height * 0.36)) })
    } catch {
      /* sizing is best-effort */
    }
    return true
  }
  let prev: ReturnType<typeof addPanel> | undefined
  for (const s of seed) prev = addPanel(api, s, prev ? { referencePanel: prev, direction: 'right' } : undefined)
  return false
}

/** What a desk is about: room that comes free goes to these, and room for another panel comes from them. */
const MIDDLE: string[] = ['chart', 'chain', 'surface'] satisfies PanelKind[]

/**
 * When a panel leaves the desk, comes back or moves, dockview gives every
 * column the same width. Here the widest of the middle takes what is over, and
 * what stands beside it keeps its width. A panel put above or below others gets
 * the width of their column; one in a column of its own has its old width, or a
 * third of the middle's room, and leaves the middle at least half.
 */
function keepWidths(api: DockviewApi) {
  type Group = DockviewApi['groups'][number]
  const docked = () => api.groups.filter((g) => g.api.location.type === 'grid')
  const kindsOf = (g: Group) => g.panels.map((p) => p.api.component)
  const isMiddle = (g: Group) => kindsOf(g).some((k) => MIDDLE.includes(k))
  const middle = () => docked().filter(isMiddle).sort((a, b) => b.width - a.width)
  const rect = (g: Group) => g.element.getBoundingClientRect()
  const apart = (a: DOMRect, b: DOMRect) => a.right <= b.left + 1 || a.left >= b.right - 1
  /** b is above or below a, and no wider */
  const spans = (a: DOMRect, b: DOMRect) => a.left <= b.left + 1 && a.right >= b.right - 1
  const extent = (rs: DOMRect[]) => Math.max(...rs.map((r) => r.right)) - Math.min(...rs.map((r) => r.left))
  /** each group before the change */
  let before = new Map<string, { r: DOMRect; panels: number }>()
  /** the width a kind of panel last had beside the middle */
  const last = new Map<string, number>()
  let widest: string[] = []
  /** a group made for a panel about to be put in it: the two are one change */
  const halfway = () => docked().some((g) => !g.panels.length)
  api.onWillMutateLayout(() => {
    // the others have no size while one fills the window: what they had before that counts
    if (api.hasMaximizedGroup() || halfway()) return
    before = new Map(docked().map((g) => [g.id, { r: rect(g), panels: g.panels.length }]))
    const mid = middle()
    widest = mid.map((g) => g.id)
    if (!mid[0]) return
    const m = rect(mid[0])
    for (const g of docked()) if (!isMiddle(g) && apart(rect(g), m)) for (const k of kindsOf(g)) last.set(k, g.width)
  })
  api.onDidMutateLayout(({ kind }) => {
    if (!['add', 'remove', 'move', 'float'].includes(kind) || api.hasMaximizedGroup() || halfway()) return
    const left = middle()
    const takes = widest.map((id) => left.find((g) => g.id === id)).find(Boolean) ?? left[0]
    if (!takes) return
    const all = docked().map((g) => {
      const r = rect(g)
      const was = before.get(g.id)
      // a group with one panel moves as it is; the one it was dropped into has one more
      const moved = !!was && kind === 'move' && g === api.activeGroup && was.panels === g.panels.length && (was.r.left !== r.left || was.r.top !== r.top || was.r.width !== r.width || was.r.height !== r.height)
      return { g, r, was: moved ? undefined : was?.r }
    })
    type Cell = (typeof all)[number]
    const m = rect(takes)
    const beside = all.filter((c) => apart(c.r, m))
    /** one group for each column beside the middle, as wide as the column */
    const columns: Cell[] = []
    for (const c of [...beside].sort((a, b) => b.r.width - a.r.width)) if (columns.every((o) => apart(o.r, c.r))) columns.push(c)
    const want = new Map<Cell, number>()
    const fresh: Cell[] = []
    for (const c of columns) {
      const was = beside.flatMap((o) => (o.was && spans(c.r, o.r) ? [o.was] : []))
      if (was.length) want.set(c, extent(was))
      else fresh.push(c)
    }
    const total = extent(all.map((c) => c.r))
    const outside = (r: DOMRect) => columns.reduce((n, c) => n + (spans(r, c.r) ? 0 : (want.get(c) ?? 0)), 0)
    const room = total - outside(m)
    for (const c of fresh) {
      const old = kindsOf(c.g).map((k) => last.get(k)).find((w) => w !== undefined)
      want.set(c, Math.min(isMiddle(c.g) ? room / 2 : (old ?? room / 3), room / 2))
    }
    // the middle itself moved to a column of its own: the widest there makes room for it
    const rest = total - outside(m)
    const big = [...columns].sort((a, b) => want.get(b)! - want.get(a)!)[0]
    if (big && rest < want.get(big)! && !all.some((c) => c.was && !apart(c.r, m))) want.set(big, (want.get(big)! + rest) / 3)
    // the middle, and what is as wide as it or wider above and below it
    for (const c of all) if (spans(c.r, m)) want.set(c, total - outside(c.r))
    // side by side within a column: as they were, unless one has just come between them
    for (const c of beside) {
      const column = columns.find((k) => !apart(k.r, c.r))!
      const joined = beside.some((o) => !o.was && !apart(column.r, o.r))
      if (c.was && !joined && c.r.width < column.r.width - 1) want.set(c, c.was.width)
    }
    // From left to right, as dockview takes the difference from the last column; a column before what is inside it.
    for (const [c, width] of [...want].sort(([a], [b]) => a.r.left - b.r.left || b.r.width - a.r.width)) c.g.api.setSize({ width })
  })
}

/** A new desk opens on the first symbol of the first watchlist, also when the lists come later. One picked before that stays. */
function useFirstSymbol(newDesk: boolean) {
  const linked = useLinked('red')
  const first = useWatchlists().lists[0]?.items[0]
  useEffect(() => {
    if (newDesk && !linked && first && !wasPicked('red')) pickLinked('red', first)
  }, [newDesk, linked, first])
}

/** this window was popped out, and the desk it came from (or another) is still open */
const moveBackBox = new Box(false)

/** What the + of a tab strip can add. By keyboard: arrows, Enter, and Escape or Tab out of it. */
function AddMenu({ byKey, onPick, onClose }: { byKey: boolean; onPick: (kind: PanelKind) => void; onClose: () => void }) {
  const menu = useRef<HTMLDivElement>(null)
  const items = () => [...menu.current!.children] as HTMLElement[]
  useEffect(() => (byKey ? items()[0] : menu.current)?.focus(), [byKey])
  const onKeyDown = (e: React.KeyboardEvent) => {
    const all = items()
    const at = all.indexOf(document.activeElement as HTMLElement)
    const to = { ArrowDown: (at + 1) % all.length, ArrowUp: at <= 0 ? all.length - 1 : at - 1, Home: 0, End: all.length - 1 }[e.key]
    if (to !== undefined) all[to].focus()
    else if (e.key === 'Enter' || e.key === ' ') all[at]?.click()
    else if (e.key === 'Escape' || e.key === 'Tab') onClose()
    else return
    e.preventDefault()
    e.stopPropagation()
  }
  return (
    <div className="add-menu" role="menu" aria-label="Add panel" tabIndex={-1} ref={menu} onKeyDown={onKeyDown} onMouseLeave={onClose}>
      {(Object.keys(PANELS) as PanelKind[]).map((k) => (
        <div key={k} role="menuitem" tabIndex={-1} onMouseMove={(e) => e.currentTarget.focus({ preventScroll: true })} onClick={() => onPick(k)}>
          {PANELS[k].title}
        </div>
      ))}
    </div>
  )
}

/** To a window of its own, or `back` to the one it came from. */
async function movePanel(api: DockviewApi, panel: IDockviewPanel, back: boolean, screenX: number, screenY: number) {
  // the keyboard goes along
  leave()
  // the place it has among the others, not the whole window
  if (api.hasMaximizedGroup()) api.exitMaximizedGroup()
  const component = kindOf(panel)
  // The draft and its review are local. Following the old link here would
  // create a different order for the same symbol in the new window.
  const seed: PanelSeed = component === 'ticket'
    ? { component, params: { link: 'none' } }
    : { component, title: panel.title, params: { ...panel.params } }
  if (!back) await tasty.popout(seed, screenX, screenY, placeOf(api, panel))
  // its last panel takes the window with it
  else if (!(await tasty.moveBack(seed, api.panels.length === 1)) || api.panels.length === 1) return
  closeMoved(panel)
}

/** A right-click on a tab, a header, or a part of a panel that has no menu of its own. */
function panelMenu(api: DockviewApi, target: Element, at: { clientX: number; clientY: number }): BuildMenu | undefined {
  const group = api.groups.find((g) => g.element.contains(target))
  const tab = target.closest('.dv-tab')
  const panel = (group && tab && group.panels[[...group.element.querySelectorAll('.dv-tab')].indexOf(tab)]) ?? group?.activePanel
  if (!panel) return undefined
  return () => {
    const kind = kindOf(panel)
    if (!api.panels.includes(panel)) return `${PANELS[kind].title} was closed.`
    const back = moveBackBox.get()
    const others = panel.group.panels.filter((p) => p !== panel)
    return {
      title: panel.title ?? PANELS[kind].title,
      items: [
        // alone, it would leave an empty window behind
        (back || api.panels.length > 1) && {
          label: `${back ? 'Move back' : 'Move to a new window'}${kind === 'ticket' ? ', without this draft' : ''}`,
          act: () => void movePanel(api, panel, back, window.screenX + at.clientX, window.screenY + at.clientY)
        },
        {
          label: 'Add panel…',
          act: () =>
            openNext(() => ({
              title: 'Add panel',
              items: (Object.keys(PANELS) as PanelKind[]).map((k) => ({
                label: PANELS[k].title,
                act: () => void newPanel(api, k, api.groups.includes(panel.group) ? panel.group : undefined)
              }))
            }))
        },
        'line',
        others.length > 0 && { label: 'Close other tabs', act: () => others.forEach((p) => p.api.close()) },
        { label: 'Close', act: () => panel.api.close() }
      ]
    }
  }
}

function HeaderActions(props: IDockviewHeaderActionsProps) {
  const api = props.containerApi
  const [menu, setMenu] = useState<'mouse' | 'keys' | null>(null)
  const add = useRef<HTMLButtonElement>(null)
  /** its panel is all the window holds: moved out, it would leave an empty one behind */
  const [alone, setAlone] = useState(api.panels.length === 1)
  /** this group fills the window */
  const [full, setFull] = useState(props.group.api.isMaximized())
  const canMoveBack = moveBackBox.use()
  useEffect(() => {
    const count = () => setAlone(api.panels.length === 1)
    count()
    const listeners = [api.onDidAddPanel(count), api.onDidRemovePanel(count), api.onDidMaximizedGroupChange(() => setFull(props.group.api.isMaximized()))]
    return () => listeners.forEach((l) => l.dispose())
  }, [api, props.group])
  const isTicket = props.activePanel?.api.component === 'ticket'
  const moveTitle = canMoveBack
    ? `Move back${isTicket ? ' (clears the draft)' : ''}`
    : isTicket
      ? 'Move to a new window (clears the draft and unlinks the ticket)'
      : 'Move to a new window (drag it to any monitor)'
  const move = (e: React.MouseEvent) => {
    const panel = props.group.activePanel
    // the second click of a double click was meant for what the first one closed: a dialog over this button
    if (panel && e.detail <= 1) void movePanel(api, panel, canMoveBack, e.screenX, e.screenY)
  }
  const close = () => {
    // the focus goes back only when it was in the menu: a click elsewhere has it by now
    if (document.activeElement?.closest('.add-menu')) add.current?.focus()
    setMenu(null)
  }
  return (
    <div className="dv-actions" onBlur={(e) => menu && !e.currentTarget.contains(e.relatedTarget) && setMenu(null)}>
      {full && (
        <button className="icon" title="Put the other panels back (⌥↩, or double-click the tab)" aria-label="Put the other panels back" onClick={() => api.exitMaximizedGroup()}>
          <Icon name="putback" />
        </button>
      )}
      <button className="icon" title="Add panel" aria-label="Add panel" aria-haspopup="menu" aria-expanded={!!menu} ref={add} onClick={(e) => setMenu(menu ? null : e.detail ? 'mouse' : 'keys')}>
        <Icon name="plus" />
      </button>
      {(canMoveBack || !alone) && (
        <button className="icon" title={moveTitle} aria-label={canMoveBack ? 'Move back' : 'Move to a new window'} onClick={move}>
          <Icon name={canMoveBack ? 'moveback' : 'popout'} />
        </button>
      )}
      {menu && (
        <AddMenu
          byKey={menu === 'keys'}
          onClose={close}
          onPick={(kind) => {
            setMenu(null)
            newPanel(api, kind, props.group)
          }}
        />
      )}
    </div>
  )
}

/** What this window's menus show a symbol in. */
function deskOf(api: DockviewApi): Desk {
  return {
    show: (kind, link, symbol) => {
      const p = api.panels.find((x) => x.api.component === kind && (x.params?.link ?? 'red') === link && (!symbol || x.params?.symbol === symbol))
      p?.api.setActive()
      return !!p
    },
    // With the charts and chains there are, not over the list it was asked for in.
    add: (kind, params) => {
      const middle = api.groups.filter((g) => g.panels.some((p) => MIDDLE.includes(p.api.component))).sort((a, b) => b.width - a.width)[0]
      const beside = api.activeGroup
      addPanel(api, { component: kind, params }, middle ? { referenceGroup: middle, direction: 'within' } : beside && { referenceGroup: beside, direction: 'right' })
    }
  }
}

/** After the frame that shows the restored desk has been painted. */
function markFirstContent() {
  requestAnimationFrame(() => setTimeout(() => tasty.mark('first-content', Date.now()), 0))
}

export function App({ init }: { init: DesktopInit }) {
  const apiRef = useRef<DockviewApi | null>(null)
  const dockRef = useRef<HTMLDivElement>(null)
  const status = useStatus()
  const lock = useLock()
  const fresh = useFreshness()
  const locked = !!lock?.locked
  const [connectionDialog, setConnectionDialog] = useState<'initial' | 'prompt' | 'manual' | 'closed'>('initial')
  const [showAgents, setShowAgents] = useState(false)
  const [showLooks, setShowLooks] = useState(false)
  const [showShortcuts, setShowShortcuts] = useState(false)
  const [newDesk, setNewDesk] = useState(false)
  useFirstSymbol(newDesk)

  useEffect(() => {
    if (status?.server?.state === 'unpaired' && connectionDialog === 'initial') setConnectionDialog('prompt')
    if (status?.server?.state === 'connected' && connectionDialog === 'prompt') setConnectionDialog('closed')
  }, [status?.server?.state, connectionDialog])

  useEffect(
    () =>
      tasty.on('desk', (c) => {
        const api = apiRef.current
        if (!api || lockBox.get()?.locked) return
        if (c.do === 'put') goTo(api, putPanel(api, c.panel.seed, c.panel.place))
        // at once: main lets keys in again after this
        else if (c.do === 'shortcuts') flushSync(() => setShowShortcuts((on) => on || !covered()))
        else void runCommand(api, c, (kind) => newPanel(api, kind))
      }),
    []
  )
  useEffect(() => tasty.on('canMoveBack', (can) => moveBackBox.set(can)), [])
  // An order put in a ticket here is seen, also when another panel fills the window or is in front of it.
  useEffect(
    () =>
      tasty.on('stage', (o) => {
        const api = apiRef.current
        if (!api || (o.color === 'none' && !document.hasFocus())) return
        const tickets = api.panels.filter((p) => kindOf(p) === 'ticket' && (p.params?.link ?? 'red') === o.color)
        if (tickets.length && !tickets.some((p) => p.api.isVisible && !api.hasMaximizedGroup())) bringForward(api, tickets[0])
      }),
    []
  )

  // Order news was clicked: the Orders panel in view, or else any, or else a new one shows its orders.
  useEffect(
    () =>
      tasty.on('showOrders', (to) => {
        const api = apiRef.current
        if (!api || lockBox.get()?.locked) return
        const all = api.panels.filter((p) => p.api.component === 'orders')
        const panel = all.find((p) => p.api.isVisible) ?? all[0] ?? addPanel(api, { component: 'orders' }, api.activeGroup ? { referenceGroup: api.activeGroup, direction: 'within' } : undefined)
        goTo(api, panel)
        showOrdersBox.set({ ...to, panelId: panel.id })
      }),
    []
  )

  // A menu in another window shows a symbol in a panel of this one.
  useEffect(() => tasty.on('showPanel', ({ kind, link }) => apiRef.current && deskOf(apiRef.current).show(kind, link)), [])
  useMenuFallback((target, at) => (apiRef.current ? panelMenu(apiRef.current, target, at) : undefined))

  // Also while locked: the lock screen covers it, and the desk is right when it opens.
  useEffect(() => tasty.on('dockLayout', (layout) => apiRef.current && returnTo(apiRef.current, layout as SerializedDockview)), [])

  const onReady = useCallback(
    (e: DockviewReadyEvent) => {
      const api = e.api
      apiRef.current = api
      setDesk(deskOf(api))
      // Every group, also a restored or popped-out one, is announced here before it gets its size.
      api.onDidAddGroup((g) => g.api.setConstraints(GROUP_MIN))
      let restored = false
      if (init.layout) {
        try {
          api.fromJSON(init.layout as Parameters<DockviewApi['fromJSON']>[0])
          restored = api.panels.length > 0
        } catch (err) {
          console.warn('layout restore failed', err)
          api.clear()
        }
      }
      if (!restored) setNewDesk(seedDefault(api, init.seed ?? [{ component: 'watchlist' }]))
      // Tab titles can include private text such as a custom watchlist name.
      const nameWindow = () => {
        const kind = api.activePanel?.api.component as PanelKind | undefined
        document.title = kind ? `${PANELS[kind].title} — Tasty Desk` : 'Tasty Desk'
      }
      nameWindow()
      api.onDidActivePanelChange(nameWindow)
      keepWidths(api)
      watchClosed(api, (panel, last) => {
        tasty.panelClosed(panel, last)
        // Reopen, however soon, must find it gone from here
        queueMicrotask(() => tasty.saveLayout(api.toJSON()))
      })
      deskKeys(api, dockRef.current!)
      // More groups side by side than the window has room for: the desk scrolls, none is out of reach.
      const fit = () => {
        dockRef.current!.style.minWidth = `${api.minimumWidth}px`
        dockRef.current!.style.minHeight = `${api.minimumHeight}px`
      }
      fit()
      let t: number | null = null
      api.onDidLayoutChange(() => {
        fit()
        if (t !== null) clearTimeout(t)
        t = window.setTimeout(() => tasty.saveLayout(api.toJSON()), 300)
      })
      if (!restored) tasty.saveLayout(api.toJSON())
      markFirstContent()
    },
    [init]
  )

  return (
    <div className={`app${locked ? ' locked' : ''}${fresh.live ? '' : ' stale'}`}>
      <UnsavedNotice />
      {/* While locked the desk stays mounted (unlock is instant) but is not painted: no account data on screen.
          Modal.tsx makes it inert under any overlay. */}
      <div className="desk" aria-hidden={locked || undefined}>
        <AccountStrip />
        <div className="workspace">
          <div className="dock" ref={dockRef}>
            <DockviewReact components={components} onReady={onReady} rightHeaderActionsComponent={HeaderActions} theme={themeDark} />
          </div>
        </div>
        <StatusBar onOpenConnection={() => setConnectionDialog('manual')} onOpenAgents={() => setShowAgents(true)} onOpenLook={() => setShowLooks(true)} perf={!!init.perfHud} />
        <Alerts />
        <Updates />
        {(connectionDialog === 'prompt' || connectionDialog === 'manual') && (
          <ServerDialog onPair={() => setConnectionDialog('manual')} onClose={() => setConnectionDialog('closed')} />
        )}
        {showAgents && <AgentDialog onClose={() => setShowAgents(false)} />}
        {showLooks && <LookDialog onClose={() => setShowLooks(false)} />}
        {showShortcuts && <ShortcutsDialog onClose={() => setShowShortcuts(false)} />}
        <AgentApprovalPrompt />
      </div>
      <LockScreen />
      <ContextMenuHost />
    </div>
  )
}

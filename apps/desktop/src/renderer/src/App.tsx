import { Component, useCallback, useEffect, useRef, useState, type FunctionComponent, type ReactNode } from 'react'
import {
  DockviewReact,
  themeDark,
  type DockviewApi,
  type DockviewReadyEvent,
  type IDockviewHeaderActionsProps,
  type IDockviewPanelProps,
  type SerializedDockview
} from 'dockview-react'
import type { DesktopInit } from '@shared/desktop'
import type { PanelKind, PanelSeed } from '@shared/types'
import { tasty } from './api'
import { AccountStrip } from './components/AccountStrip'
import { AgentApprovalPrompt } from './components/AgentApproval'
import { AgentDialog } from './components/AgentDialog'
import { Icon, PanelLink } from './components/common'
import { LockScreen } from './components/LockScreen'
import { ServerDialog } from './components/ServerDialog'
import { StatusBar } from './components/StatusBar'
import { returnTo } from './dockLayout'
import { lockBox, setLinked, useFreshness, useLinked, useLock, useStatus, useUnsaved, useWatchlists, wasPicked } from './store/app'
import { Account } from './panels/Account'
import { Chart } from './panels/Chart'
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
          <PanelLink.Provider value={params.link}>
            <Inner params={params} update={update} setTitle={setTitle} />
          </PanelLink.Provider>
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
  return api.addPanel({
    id: newPanelId(seed.component),
    component: seed.component,
    title: seed.title ?? PANELS[seed.component].title,
    params: { link: 'red', ...seed.params, kind: seed.component },
    position
  })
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
 * what stands beside it keeps its width; a panel that comes back has its old one.
 */
function keepWidths(api: DockviewApi) {
  type Group = DockviewApi['groups'][number]
  const docked = () => api.groups.filter((g) => g.api.location.type === 'grid')
  const kindsOf = (g: Group) => g.panels.map((p) => p.api.component)
  const isMiddle = (g: Group) => kindsOf(g).some((k) => MIDDLE.includes(k))
  const middle = () => docked().filter(isMiddle).sort((a, b) => b.width - a.width)
  /** by group, and by what was in it */
  let widths = new Map<string, number>()
  const last = new Map<string, number>()
  let widest: string[] = []
  api.onWillMutateLayout(() => {
    widths = new Map(docked().map((g) => [g.id, g.width]))
    widest = middle().map((g) => g.id)
    for (const g of docked()) if (!isMiddle(g)) for (const k of kindsOf(g)) last.set(k, g.width)
  })
  api.onDidMutateLayout(({ kind }) => {
    if (!['add', 'remove', 'move', 'float'].includes(kind)) return
    const left = middle()
    const takes = widest.map((id) => left.find((g) => g.id === id)).find(Boolean) ?? left[0]
    if (!takes) return
    const m = takes.element.getBoundingClientRect()
    // above or below it is as wide as it
    const beside = docked().filter((g) => {
      const r = g.element.getBoundingClientRect()
      return r.right <= m.left + 1 || r.left >= m.right - 1
    })
    const want = beside.map((g) => widths.get(g.id) ?? last.get(kindsOf(g)[0] ?? '') ?? g.width)
    beside.forEach((g, n) => g.api.setSize({ width: want[n] }))
  })
}

/** A new desk opens on the first symbol of the first watchlist, also when the lists come later. One picked before that stays. */
function useFirstSymbol(newDesk: boolean) {
  const linked = useLinked('red')
  const first = useWatchlists().lists[0]?.items[0]
  useEffect(() => {
    if (newDesk && !linked && first && !wasPicked('red')) setLinked('red', first)
  }, [newDesk, linked, first])
}

function HeaderActions(props: IDockviewHeaderActionsProps) {
  const [open, setOpen] = useState(false)
  /** its panel is all the window holds: moved out, it would leave an empty one behind */
  const [alone, setAlone] = useState(props.containerApi.panels.length === 1)
  useEffect(() => {
    const count = () => setAlone(props.containerApi.panels.length === 1)
    count()
    const added = props.containerApi.onDidAddPanel(count)
    const removed = props.containerApi.onDidRemovePanel(count)
    return () => (added.dispose(), removed.dispose())
  }, [props.containerApi])
  const moveTitle = props.activePanel?.api.component === 'ticket'
    ? 'Move to a new window (clears the draft and unlinks the ticket)'
    : 'Move to a new window (drag it to any monitor)'
  const popout = (e: React.MouseEvent) => {
    const panel = props.group.activePanel
    // the second click of a double click was meant for what the first one closed: a dialog over this button
    if (!panel || e.detail > 1) return
    const component = panel.api.component as PanelKind
    // The draft and its review are local. Following the old link here would
    // create a different order for the same symbol in the new window.
    const seed: PanelSeed = component === 'ticket'
      ? { component, params: { link: 'none' } }
      : { component, title: panel.title, params: { ...panel.params } }
    void tasty.popout(seed, e.screenX, e.screenY).then(() => panel.api.close())
  }
  return (
    <div className="dv-actions">
      <button className="icon" title="Add panel" aria-label="Add panel" onClick={() => setOpen((o) => !o)}>
        <Icon name="plus" />
      </button>
      {!alone && (
        <button className="icon" title={moveTitle} aria-label="Move to a new window" onClick={popout}>
          <Icon name="popout" />
        </button>
      )}
      {open && (
        <div className="add-menu" onMouseLeave={() => setOpen(false)}>
          {(Object.keys(PANELS) as PanelKind[]).map((k) => (
            <div
              key={k}
              onClick={() => {
                setOpen(false)
                addPanel(props.containerApi, { component: k }, { referenceGroup: props.group, direction: 'within' })
              }}
            >
              {PANELS[k].title}
            </div>
          ))}
        </div>
      )}
    </div>
  )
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
  const [newDesk, setNewDesk] = useState(false)
  useFirstSymbol(newDesk)

  useEffect(() => {
    if (status?.server?.state === 'unpaired' && connectionDialog === 'initial') setConnectionDialog('prompt')
    if (status?.server?.state === 'connected' && connectionDialog === 'prompt') setConnectionDialog('closed')
  }, [status?.server?.state, connectionDialog])

  useEffect(
    () =>
      tasty.on('addPanel', (seed) => {
        const api = apiRef.current
        if (!api || lockBox.get()?.locked) return
        addPanel(api, seed, api.activeGroup ? { referenceGroup: api.activeGroup, direction: 'within' } : undefined)
      }),
    []
  )

  // Also while locked: the lock screen covers it, and the desk is right when it opens.
  useEffect(() => tasty.on('dockLayout', (layout) => apiRef.current && returnTo(apiRef.current, layout as SerializedDockview)), [])

  const onReady = useCallback(
    (e: DockviewReadyEvent) => {
      const api = e.api
      apiRef.current = api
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
        <StatusBar onOpenConnection={() => setConnectionDialog('manual')} onOpenAgents={() => setShowAgents(true)} perf={!!init.perfHud} />
        {(connectionDialog === 'prompt' || connectionDialog === 'manual') && (
          <ServerDialog onPair={() => setConnectionDialog('manual')} onClose={() => setConnectionDialog('closed')} />
        )}
        {showAgents && <AgentDialog onClose={() => setShowAgents(false)} />}
        <AgentApprovalPrompt />
      </div>
      <LockScreen />
    </div>
  )
}

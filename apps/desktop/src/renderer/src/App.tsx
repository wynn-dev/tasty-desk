import { Component, useCallback, useEffect, useRef, useState, type FunctionComponent, type ReactNode } from 'react'
import {
  DockviewReact,
  themeDark,
  type DockviewApi,
  type DockviewReadyEvent,
  type IDockviewHeaderActionsProps,
  type IDockviewPanelProps
} from 'dockview-react'
import { cancelResults, shownVersion } from '@shared/cancels'
import type { DesktopInit } from '@shared/desktop'
import type { OrderIntent, PanelKind, PanelSeed } from '@shared/types'
import { tasty } from './api'
import { AccountStrip } from './components/AccountStrip'
import { AgentApprovalPrompt } from './components/AgentApproval'
import { AgentDialog } from './components/AgentDialog'
import { Icon, PanelLink } from './components/common'
import { ConnectionBanner } from './components/ConnectionBanner'
import { LockScreen } from './components/LockScreen'
import { ServerDialog } from './components/ServerDialog'
import { StatusBar } from './components/StatusBar'
import { cancelResultText } from './orders'
import { dismissAlarm, useAlarms, useFreshness, useIntents, useLock, useStatus, useUnsaved } from './store/app'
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

/** Server alarms (e.g. an order result that could not be saved): shown until dismissed. */
function AlarmBar() {
  const alarms = useAlarms()
  if (!alarms.length) return null
  return (
    <div className="alarm-bar">
      {alarms.map((a, i) => (
        <div key={`${a.time}-${i}`} className={`alarm alarm-${a.level}`}>
          <b>{a.level === 'critical' ? 'ALARM' : 'Warning'}</b> {new Date(a.time).toLocaleTimeString([], { hour12: false })} {a.message}
          <button className="small ghost" onClick={() => dismissAlarm(a)}>
            Dismiss
          </button>
        </div>
      ))}
    </div>
  )
}

/** A fact about this computer, not about one order: above everything, dialogs and the lock screen too, until a save works. */
function UnsavedNotice() {
  if (!useUnsaved()) return null
  return (
    <div className="unsaved-notice" role="alert">
      <b>Not saved</b> An order action could not be saved on this Mac. If you quit now, Tasty Desk loses track of it. Check Orders, and free up disk space.
    </div>
  )
}

/** Cancels whose orders filled, partly filled or ended some other way: shown on every panel layout until dismissed. */
function CancelResults() {
  const deviceId = useStatus()?.server?.deviceId
  const found = cancelResults([...useIntents().values()], deviceId)
  // Every cancel the notice stands for, or an earlier one would bring it back after a restart.
  const dismiss = (shown: OrderIntent[]) => void Promise.all(shown.map((i) => tasty.acknowledgeIntent(i.id, shownVersion(i), i.outcome))).catch(() => {})
  if (!found.length) return null
  return (
    <div className="alarm-bar cancel-results">
      {found.map(({ intent: i, covers }) => (
        <div key={i.id} className="alarm alarm-warning" data-intent={i.id}>
          <span>
            <b>Cancel result</b> {i.accountNumber}: {cancelResultText(i)} · {i.summary.slice(1, -1).join(', ') || i.summary[0]}
            {i.error ? ` · ${i.error}` : ''}
          </span>
          <button className="small ghost" onClick={() => dismiss(covers)}>
            Dismiss
          </button>
        </div>
      ))}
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

function seedDefault(api: DockviewApi, seed: PanelSeed[]) {
  const kinds = seed.map((s) => s.component)
  // Default desk: watchlist | chart | ticket on top, account tabs below.
  if (kinds.join() === 'watchlist,chart,ticket,positions,orders,account') {
    const wl = addPanel(api, seed[0])
    const chart = addPanel(api, seed[1], { referencePanel: wl, direction: 'right' })
    addPanel(api, seed[2], { referencePanel: chart, direction: 'right' })
    const pos = addPanel(api, seed[3], { referencePanel: chart, direction: 'below' })
    addPanel(api, seed[4], { referencePanel: pos, direction: 'within' })
    addPanel(api, seed[5], { referencePanel: pos, direction: 'within' })
    pos.api.setActive()
    try {
      wl.group.api.setSize({ width: 430 })
      pos.group.api.setSize({ height: 280 })
    } catch {
      /* sizing is best-effort */
    }
    return
  }
  let prev: ReturnType<typeof addPanel> | undefined
  for (const s of seed) prev = addPanel(api, s, prev ? { referencePanel: prev, direction: 'right' } : undefined)
}

function HeaderActions(props: IDockviewHeaderActionsProps) {
  const [open, setOpen] = useState(false)
  const moveTitle = props.activePanel?.api.component === 'ticket'
    ? 'Move to a new window (clears the draft and unlinks the ticket)'
    : 'Move to a new window (drag it to any monitor)'
  const popout = (e: React.MouseEvent) => {
    const panel = props.group.activePanel
    if (!panel) return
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
      <button className="icon" title={moveTitle} aria-label="Move to a new window" onClick={popout}>
        <Icon name="popout" />
      </button>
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

  useEffect(() => {
    if (status?.server?.state === 'unpaired' && connectionDialog === 'initial') setConnectionDialog('prompt')
    if (status?.server?.state === 'connected' && connectionDialog === 'prompt') setConnectionDialog('closed')
  }, [status?.server?.state, connectionDialog])

  useEffect(
    () =>
      tasty.on('addPanel', (seed) => {
        const api = apiRef.current
        if (!api) return
        addPanel(api, seed, api.activeGroup ? { referenceGroup: api.activeGroup, direction: 'within' } : undefined)
      }),
    []
  )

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
      if (!restored) seedDefault(api, init.seed ?? [{ component: 'watchlist' }])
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
        <AlarmBar />
        <CancelResults />
        <ConnectionBanner />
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

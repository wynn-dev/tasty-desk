// The adaptive shell. One component tree for every pose, so unfolding the Duo
// keeps the symbol, the staged order and every store; only the arrangement
// changes:
//   compact (outer screen, normal iPhone)  tab bar: Watch · Chart · Chain · Trade · Account
//   desk (inner screen flat, iPad)         watchlist | chart | ticket/chain/positions/orders, draggable splits
//   split (half open)                      chart on one side of the fold, trading on the other
import { useHinge, useReservedRegions, useSizeClass, useWindowSegments, useWindowSize } from 'one'
import { Gestures, useGesture } from 'one/gestures'
import { useMemo, useRef, useState, type ReactNode } from 'react'
import { dayChange, dayChangePct, dir, pct, px, signed } from '../lib/format'
import { useFresh, useQuote } from '../lib/quotes'
import { useQuoteSubs } from '../lib/subs'
import { conn } from '../lib/conn'
import { haptic } from '../lib/haptics'
import { chooseLayout, clampSplit, type Layout, type LayoutInput, type Rect } from '../lib/layout'
import { TEST_HOOKS } from '../lib/hooks'
import { ui, type CompactTab, type SideTab } from '../lib/state'
import { useStore } from '../lib/store'
import { layoutOverride } from '../lib/testing'
import { AccountLine, AccountScreen, Orders, Positions } from './Account'
import { EnvTag } from './bits'
import { Chain } from './Chain'
import { ChartPanel } from './ChartPanel'
import { SettingsSheet } from './Settings'
import { Ticket } from './Ticket'
import { Watchlist } from './Watchlist'

/** Needs a UI.ReservedRegions.Provider around the window (App does that). */
export function Shell({ force: forced }: { force?: LayoutInput }) {
  const override = useStore(layoutOverride)
  const force = forced ?? (TEST_HOOKS ? (override ?? undefined) : undefined)
  const win = useWindowSize()
  const sc = useSizeClass()
  const hinge = useHinge()
  const segments = useWindowSegments()
  const occlusions = useReservedRegions({ kind: 'occlusion' })
  const fullscreen = useStore(ui, (s) => s.chartFullscreen)
  const [settingsOpen, setSettings] = useState(false)
  const layout: Layout = useMemo(
    () =>
      chooseLayout(
        force ?? {
          width: win.width,
          height: win.height,
          horizontal: sc.horizontal,
          hinge: hinge ? { status: hinge.status } : null,
          segments,
          occlusions: occlusions.filter((o) => o.isActive).map((o) => o.frame)
        }
      ),
    [force, win.width, win.height, sc.horizontal, hinge?.status, segments, occlusions]
  )
  const openSettings = () => setSettings(true)

  let body: ReactNode
  if (fullscreen)
    body = (
      <div className="col grow" style={{ paddingTop: 'env(safe-area-inset-top, 0px)', paddingBottom: 'env(safe-area-inset-bottom, 0px)' }}>
        <ChartPanel testID="chart-full" />
      </div>
    )
  else if (layout.mode === 'compact') body = <Compact onSettings={openSettings} occlusion={layout.occlusion} />
  else if (layout.mode === 'desk') body = <Desk columns={layout.columns} occlusion={layout.occlusion} width={force?.width ?? win.width} onSettings={openSettings} />
  else body = <Split first={layout.first} second={layout.second} axis={layout.axis} occlusion={layout.occlusion} onSettings={openSettings} />

  const mode = fullscreen ? 'fullscreen' : layout.mode === 'split' ? `split-${layout.axis}` : layout.mode === 'desk' ? `desk-${layout.columns}` : 'compact'
  // a forced pose is as tall as the real one, at the bottom of the window, where the keyboard comes up
  const above = force ? Math.max(0, win.height - force.height) : 0
  return (
    <div className="col grow" style={{ marginTop: above }} data-testid={`layout-${mode}`}>
      {body}
      {TEST_HOOKS ? (
        <button type="button" data-testid="layout-mode" style={{ position: 'absolute', left: 0, bottom: 0, width: 2, height: 2, opacity: 0.02, fontSize: 1 }}>
          {mode}
        </button>
      ) : null}
      <SettingsSheet open={settingsOpen} onClose={() => setSettings(false)} />
    </div>
  )
}

// ------------------------------------------------------------------ status

export function ConnBadge() {
  const c = useStore(conn)
  const label =
    c.state === 'ready' ? (c.status?.marketData === 'connected' ? 'LIVE' : 'NO QUOTES') : c.state === 'failed' ? 'REFUSED' : c.state === 'connecting' || c.state === 'authenticating' ? 'CONNECTING' : 'OFFLINE · CACHED'
  const dot = c.state === 'ready' ? (c.status?.marketData === 'connected' ? 'dot dotUp' : 'dot dotWarn') : c.state === 'failed' ? 'dot dotDown' : 'dot dotWarn'
  return (
    <span className="row" style={{ gap: 6 }} data-testid="conn-badge">
      <span className={dot} />
      <EnvTag env={c.status?.env} />
      <span className="lbl" data-testid="conn-label">
        {label}
      </span>
      {c.status?.readOnly ? <span className="lbl accent">READ-ONLY</span> : null}
    </span>
  )
}

function FailedBanner() {
  const c = useStore(conn)
  if (c.state !== 'failed') return null
  return (
    <div className="banner bannerErr" data-testid="refused-banner">
      {c.closeCode === 4403 ? 'This iPhone was revoked on the server. Unpair in Settings and pair again.' : c.error ?? 'The server refused this iPhone.'}
    </div>
  )
}

// ------------------------------------------------------------------ compact

const TABS: { id: CompactTab; label: string }[] = [
  { id: 'watch', label: 'Watch' },
  { id: 'chart', label: 'Chart' },
  { id: 'chain', label: 'Chain' },
  { id: 'trade', label: 'Trade' },
  { id: 'account', label: 'Account' }
]

function Compact({ onSettings, occlusion }: { onSettings: () => void; occlusion: Rect | null }) {
  const tab = useStore(ui, (s) => s.tab)
  // Keep the header's content clear of the status/camera island (outer Duo screen: 84x174 at
  // the top right); the header is at least as tall as the island and padded on the right.
  const reserve = occlusion ? occlusion.width + 8 : 0
  const minHeader = occlusion ? occlusion.y + occlusion.height : 0
  return (
    <div className="col grow">
      <div
        className="col"
        style={{ paddingTop: 'env(safe-area-inset-top, 0px)', paddingRight: reserve, minHeight: minHeader, justifyContent: 'flex-end', borderBottom: '1px solid var(--line)', backgroundColor: 'var(--panel)' }}
        data-testid="compact-header"
      >
        <div className="row" style={{ height: 44, gap: 10, paddingLeft: 12 }}>
          <ConnBadge />
          <span className="grow" />
          <button type="button" className="iconBtn" onClick={onSettings} aria-label="Settings" data-testid="open-settings">
            ⚙
          </button>
        </div>
        {tab !== 'chart' ? <SymbolStrip /> : null}
        {tab !== 'account' ? (
          <div style={{ padding: '6px 12px 10px' }}>
            <AccountLine compactLine />
          </div>
        ) : null}
      </div>
      <FailedBanner />
      <div className="col grow overTabs">
        {tab === 'watch' ? <Watchlist openTab="chart" /> : null}
        {tab === 'chart' ? <ChartPanel compact /> : null}
        {tab === 'chain' ? <Chain /> : null}
        {tab === 'trade' ? <Ticket /> : null}
        {tab === 'account' ? <AccountScreen /> : null}
      </div>
      <nav className="tabbar" data-testid="tabbar">
        {TABS.map((t) => (
          <button
            key={t.id}
            type="button"
            className={t.id === tab ? 'tab tabOn' : 'tab'}
            data-testid={`tab-${t.id}`}
            onClick={() => {
              if (t.id !== tab) haptic.select()
              ui.set((s) => ({ ...s, tab: t.id }))
            }}
          >
            <span className={t.id === tab ? 'tabMark tabMarkOn' : 'tabMark'} />
            {t.label}
          </button>
        ))}
      </nav>
    </div>
  )
}

/** The followed symbol with its live price; tap for the chart. */
function SymbolStrip() {
  const inst = useStore(ui, (s) => s.symbol)
  const q = useQuote(inst.streamerSymbol)
  const fresh = useFresh(inst.streamerSymbol)
  useQuoteSubs([inst.streamerSymbol])
  const ch = dayChange(q)
  return (
    <button
      type="button"
      className="row"
      style={{ height: 40, gap: 10, paddingLeft: 12, background: 'transparent', border: 0 }}
      onClick={() => ui.set((s) => ({ ...s, tab: 'chart' }))}
      data-testid="symbol-strip"
    >
      <span className="sym" style={{ fontSize: 17 }}>
        {inst.symbol}
      </span>
      <span className={fresh ? 'strong' : 'stale'} style={{ fontSize: 17 }}>
        {px(q?.last)}
      </span>
      <span className={fresh ? dir(ch) : 'stale'} style={{ fontWeight: 600 }}>
        {signed(ch)} {pct(dayChangePct(q))}
      </span>
    </button>
  )
}

// ------------------------------------------------------------------ side panel (desk and split)

function SidePanel({
  withWatch,
  reserveRight = 0,
  headMinHeight = 0,
  withAccount,
  onSettings
}: {
  withWatch?: boolean
  /** points to keep clear on the right of the head (camera housing) */
  reserveRight?: number
  /** the head is at least this tall, so nothing below it sits under the housing */
  headMinHeight?: number
  withAccount?: boolean
  onSettings?: () => void
}) {
  const side = useStore(ui, (s) => s.side)
  const tabs: { id: SideTab | 'watch'; label: string }[] = [
    ...(withWatch ? [{ id: 'watch' as const, label: 'WATCH' }] : []),
    { id: 'ticket', label: 'TICKET' },
    { id: 'chain', label: 'CHAIN' },
    { id: 'positions', label: 'POS' },
    { id: 'orders', label: 'ORD' }
  ]
  const [watch, setWatch] = useState(false)
  const current = watch && withWatch ? 'watch' : side
  return (
    <div className="panel grow" data-testid="side-panel">
      <div className="col" style={{ minHeight: headMinHeight, paddingRight: reserveRight, justifyContent: 'space-between', borderBottom: '1px solid var(--line)', backgroundColor: 'var(--panel)' }}>
      <div className="row" style={{ height: 40, gap: 4, paddingLeft: 10, paddingRight: 6 }}>
        {tabs.map((t) => (
          <button
            key={t.id}
            type="button"
            className={t.id === current ? 'chip chipOn' : 'chip'}
            style={{ paddingLeft: 8, paddingRight: 8 }}
            data-testid={`side-${t.id}`}
            onClick={() => {
              haptic.select()
              if (t.id === 'watch') setWatch(true)
              else {
                setWatch(false)
                ui.set((s) => ({ ...s, side: t.id as SideTab }))
              }
            }}
          >
            {t.label}
          </button>
        ))}
        <span className="grow" />
        {onSettings ? (
          <button type="button" className="iconBtn" onClick={onSettings} aria-label="Settings" data-testid="open-settings">
            ⚙
          </button>
        ) : null}
      </div>
      {headMinHeight > 60 ? (
        <div style={{ padding: '4px 10px 8px' }}>{withAccount ? <AccountLine compactLine /> : <SymbolStrip />}</div>
      ) : null}
      </div>
      <div className="col grow">
        {current === 'watch' ? <Watchlist dense /> : null}
        {current === 'ticket' ? <Ticket /> : null}
        {current === 'chain' ? <Chain wide onTrade={() => ui.set((s) => ({ ...s, side: 'ticket' }))} /> : null}
        {current === 'positions' ? <Positions /> : null}
        {current === 'orders' ? <Orders /> : null}
      </div>
    </div>
  )
}

// ------------------------------------------------------------------ desk

function Sash({ onDrag, testID }: { onDrag: (dx: number, phase: 'start' | 'move' | 'end') => void; testID: string }) {
  const [active, setActive] = useState(false)
  const ref = useGesture(
    useMemo(
      () =>
        Gestures.pan({
          onStart: () => {
            setActive(true)
            haptic.tap('soft')
            onDrag(0, 'start')
          },
          onChange: (e) => onDrag(e.translation.x, 'move'),
          onEnd: (e) => {
            setActive(false)
            onDrag(e.translation.x, 'end')
          }
        }),
      [onDrag]
    )
  )
  return (
    <div ref={ref} className="sash" data-testid={testID} role="separator" aria-label="Resize panes">
      <span className={active ? 'sashGrip sashActive' : 'sashGrip'} />
    </div>
  )
}

function Desk({ columns, occlusion, width, onSettings }: { columns: 2 | 3; occlusion: Rect | null; width: number; onSettings: () => void }) {
  const split = useStore(ui, (s) => s.deskSplit)
  const start = useRef(split)
  const W = Math.max(1, width)
  const MIN = 220
  // [watchlist end, chart end] as fractions of the width
  const [a, b] = columns === 3 ? split : [0, split[1]]
  const setSplit = (next: [number, number]) => ui.set((s) => ({ ...s, deskSplit: next }))
  const dragA = useMemo(
    () => (dx: number, phase: 'start' | 'move' | 'end') => {
      if (phase === 'start') start.current = ui.get().deskSplit
      const s0 = start.current
      const na = clampSplit(s0[0] + dx / W, s0[1] * W, MIN)
      setSplit([Math.min(na, s0[1] - MIN / W), s0[1]])
    },
    [W]
  )
  const dragB = useMemo(
    () => (dx: number, phase: 'start' | 'move' | 'end') => {
      if (phase === 'start') start.current = ui.get().deskSplit
      const s0 = start.current
      const lo = (columns === 3 ? s0[0] : 0) + MIN / W
      setSplit([s0[0], Math.min(1 - 260 / W, Math.max(lo + 0.1, s0[1] + dx / W))])
    },
    [W, columns]
  )
  const topbarH = 42
  // the camera housing: keep the top bar's right end and the side panel's head clear of it
  const reserveTop = occlusion ? occlusion.width + 8 : 0
  const reserveSide = occlusion && occlusion.y + occlusion.height > topbarH ? occlusion.width : 0
  return (
    <div className="col grow">
      <div className="topbar" style={{ paddingRight: 12 + reserveTop }}>
        <span className="brandMark" style={{ fontSize: 10 }}>
          Tasty Desk
        </span>
        <ConnBadge />
        <span style={{ width: 1, height: 22, backgroundColor: 'var(--line)' }} />
        <AccountLine />
        <span className="grow" />
      </div>
      <FailedBanner />
      <div className="row grow" style={{ alignItems: 'stretch' }}>
        {columns === 3 ? (
          <>
            <div className="col" style={{ width: a * W - 5 }}>
              <Watchlist dense />
            </div>
            <Sash onDrag={dragA} testID="sash-watch" />
          </>
        ) : null}
        <div className="col" style={{ width: (b - a) * W - 11 }}>
          <ChartPanel testID="chart" />
        </div>
        <Sash onDrag={dragB} testID="sash-side" />
        <div className="col grow">
          <SidePanel withWatch={columns === 2} reserveRight={reserveSide} headMinHeight={reserveSide && occlusion ? occlusion.y + occlusion.height - topbarH : 0} onSettings={onSettings} />
        </div>
      </div>
    </div>
  )
}

// ------------------------------------------------------------------ split across the fold

function Split({ first, second, axis, occlusion, onSettings }: { first: Rect; second: Rect; axis: 'row' | 'column'; occlusion: Rect | null; onSettings: () => void }) {
  const place = (r: Rect) => ({ position: 'absolute' as const, left: r.x, top: r.y, width: r.width, height: r.height, display: 'flex', flexDirection: 'column' as const })
  const hit = !!occlusion && occlusion.x >= second.x && occlusion.y < second.y + 60
  const inSecond = hit ? occlusion!.width + 6 : 0
  const headMin = hit ? occlusion!.y + occlusion!.height - second.y : 0
  return (
    <div className="grow" style={{ position: 'relative' }} data-testid={`split-${axis}`}>
      <div style={place(first)} data-testid="segment-first">
        <div className="topbar">
          <ConnBadge />
          <span className="grow" />
          {!hit ? <AccountLine compactLine /> : null}
        </div>
        <ChartPanel compact={axis === 'column'} />
      </div>
      <div style={place(second)} data-testid="segment-second">
        <SidePanel withWatch reserveRight={inSecond} headMinHeight={headMin} withAccount onSettings={onSettings} />
      </div>
    </div>
  )
}

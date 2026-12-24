// The adaptive shell. One component tree for every pose, so unfolding the Duo
// keeps the symbol, the staged order and every store; only the arrangement
// changes:
//   compact (outer screen, normal iPhone)  tab bar: Watch · Chart · Chain · Trade · Account
//   desk (inner screen flat, iPad)         watchlist | chart | ticket/chain/positions/orders, draggable splits
//   split (half open)                      chart on one side of the fold, trading on the other
// Every pane asks lib/layout.ts what the housing, the clock and the safe areas
// leave of it; a pane's first rows stand beside them, the rest under them. A
// line with too little room drops its last items whole (see .drop).
import { useWindowSize } from 'one'
import { Gestures, useGesture } from 'one/gestures'
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { nameOf } from '@tasty-desk/core/symbols'
import { dayChange, dir } from '../lib/format'
import { useFresh, useQuote } from '../lib/quotes'
import { useQuoteSubs } from '../lib/subs'
import { conn } from '../lib/conn'
import { haptic } from '../lib/haptics'
import { arrangement, BAR, besideCorners, chooseLayout, cornerHeight, deskBar, deskWidths, dragSash, headerLines, headerRows, noticeRoom, noticesMost, spaceIn, tabText, type DeskSplit, type LayoutInput, type Rect, type Space } from '../lib/layout'
import { TEST_HOOKS } from '../lib/hooks'
import { opened } from '../lib/openedLink'
import { quoteSlots, slotWidth } from '../lib/slots'
import { screenMoved } from '../lib/orderSheet'
import { ui, type CompactTab, type SideTab } from '../lib/state'
import { useStore } from '../lib/store'
import { auditing } from '../lib/testing'
import { barText, useTextScale } from '../lib/textScale'
import { AccountLine, AccountPicker, AccountScreen, Orders, Positions } from './Account'
import { Answers, LostExits, useTold } from './Answers'
import { EnvTag } from './bits'
import { Chain } from './Chain'
import { ChartPanel } from './ChartPanel'
import { useWindowShape, windowShape } from './reserve'
import { SettingsSheet } from './Settings'
import { Ticket } from './Ticket'
import { Watchlist } from './Watchlist'

export function Shell({ force }: { force?: LayoutInput }) {
  const shape = useWindowShape(force)
  useLayoutEffect(() => windowShape.set(shape), [shape])
  const win = useWindowSize()
  const fullscreen = useStore(ui, (s) => s.chartFullscreen)
  // `times` opened: each time anew, from the top and with nothing asked
  const [settings, setSettings] = useState({ open: false, times: 0 })
  const openSettings = () => setSettings((s) => ({ open: true, times: s.times + 1 }))
  const layout = useMemo(() => chooseLayout(shape), [shape])
  const space = useMemo(() => spaceIn(shape), [shape])
  const told = useNotices()

  let body: ReactNode
  // half open, the fold between the parts can be neither seen nor touched: full screen fills the chart's part
  if (layout.mode === 'split') body = <Split first={layout.first} second={layout.second} axis={layout.axis} shape={shape} fullscreen={fullscreen} onSettings={openSettings} />
  else if (fullscreen)
    body = (
      <>
        <ChartPanel testID="chart-full" space={told ? { ...space, ...NO_FOOT } : space} />
        <Banners left={space.bl?.width} right={space.br?.width} foot={space.bottom} height={cornerFoot(space)} most={noticesMost(shape.height)} />
      </>
    )
  else if (layout.mode === 'compact') body = <Compact shape={shape} space={space} onSettings={openSettings} />
  else body = <Desk columns={layout.columns} shape={shape} space={space} onSettings={openSettings} />

  const mode = fullscreen ? 'fullscreen' : layout.mode === 'split' ? `split-${layout.axis}` : layout.mode === 'desk' ? `desk-${layout.columns}` : 'compact'
  useEffect(() => screenMoved, arrangement(layout, shape, fullscreen))
  // a split's panes stand where the fold leaves them and pad themselves
  const own = layout.mode === 'split'
  // a forced pose is as tall as the real one, at the bottom of the window, where the keyboard comes up
  const above = Math.max(0, win.height - shape.height)
  // the screen check wants it as wide too; other tests tap what the window shows
  const across = useStore(auditing) && shape.width > win.width ? shape.width : undefined
  return (
    <div
      className="col grow"
      style={{ width: across, boxSizing: 'border-box', marginTop: above, paddingLeft: own ? 0 : space.left, paddingRight: own ? 0 : space.right, paddingTop: own ? 0 : space.top, backgroundColor: 'var(--panel)' }}
      data-testid={`layout-${mode}`}
    >
      {body}
      {TEST_HOOKS ? (
        <button type="button" data-testid="layout-mode" style={{ position: 'absolute', left: 0, bottom: 0, width: 2, height: 2, opacity: 0.02, fontSize: 1 }}>
          {mode}
        </button>
      ) : null}
      <SettingsSheet key={settings.times} open={settings.open} onClose={() => setSettings((s) => ({ ...s, open: false }))} />
    </div>
  )
}

/** A pane's first rows: beside the housing or clock, and at least as deep. */
function PaneTop({ space, height = 0, pack = 'space-evenly', testID, children }: { space: Space; height?: number; pack?: 'space-evenly' | 'flex-start'; testID?: string; children: ReactNode }) {
  return (
    <div
      className="col bar"
      style={{
        flex: 'none',
        // the hairline is the last of it
        minHeight: Math.max(height, cornerHeight(space)) - 1,
        paddingLeft: space.tl?.width ?? 0,
        paddingRight: space.tr?.width ?? 0,
        justifyContent: pack,
        borderBottom: '1px solid var(--line)',
        backgroundColor: 'var(--panel)'
      }}
      data-testid={testID}
    >
      {children}
    </div>
  )
}

/** Three sliders, drawn: a gear glyph comes out as a coloured emoji. */
function Gear({ onPress }: { onPress: () => void }) {
  return (
    <button type="button" className="iconBtn" style={{ width: 44, flex: 'none' }} onClick={onPress} aria-label="Settings" data-testid="open-settings">
      <svg width={18} height={18} viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round">
        <path d="M1.5 4H8M13 4h3.5M1.5 9H3M8 9h8.5M1.5 14H10M15 14h1.5" />
        <circle cx={10.5} cy={4} r={2.1} />
        <circle cx={5.5} cy={9} r={2.1} />
        <circle cx={12.5} cy={14} r={2.1} />
      </svg>
    </button>
  )
}

// ------------------------------------------------------------------ status

/** The dot and the server stay; the words go first. */
export function ConnBadge() {
  const c = useStore(conn)
  const live = c.status?.marketData === 'connected'
  const label = c.state === 'ready' ? (live ? 'LIVE' : 'NO QUOTES') : c.state === 'failed' ? 'REFUSED' : c.state === 'connecting' || c.state === 'authenticating' ? 'CONNECTING' : 'OFFLINE · CACHED'
  const dot = c.state === 'ready' ? (live ? 'dot dotUp' : 'dot dotWarn') : c.state === 'failed' ? 'dot dotDown' : 'dot dotWarn'
  return (
    <span className="drop" style={{ flex: '0 1 auto', columnGap: 8 }} data-testid="conn-badge">
      <span className="row" style={{ gap: 6 }}>
        <span className={dot} />
        <EnvTag env={c.status?.env} />
      </span>
      <span className="lbl" data-testid="conn-label">
        {label}
      </span>
      {c.status?.readOnly ? <span className="lbl accent">READ-ONLY</span> : null}
    </span>
  )
}

/** How many notices belong on every screen: a refused connection, a pairing link that was not used, an exit a bracket lost, and what became of an order whose ticket is gone from the screen. */
const useNotices = () => {
  const failed = useStore(conn, (c) => c.state === 'failed')
  const link = useStore(opened, (o) => !!o && 'unused' in o)
  return useTold() + Number(failed) + Number(link)
}

/** Under a full screen chart the notices take the window's end, and what covers it, from the chart. */
const NO_FOOT = { bottom: 0, bl: null, br: null }
const cornerFoot = (s: Space) => Math.max(s.bl?.height ?? 0, s.br?.height ?? 0)

/** `left`, `right`, `foot`: what covers them there, kept clear. `height`: how far up it reaches. `most`: they scroll from there. */
function Banners({ left = 0, right = 0, foot = 0, height = 0, most }: { left?: number; right?: number; foot?: number; height?: number; most: number }) {
  const count = useNotices()
  if (!count) return null
  return (
    <div className="col" style={{ flex: 'none', boxSizing: 'border-box', minHeight: height, paddingLeft: left, paddingRight: right, paddingBottom: foot, backgroundColor: 'var(--panel-2)' }} data-testid="notices">
      {/* so that nobody takes the ones in view for all there are */}
      {count > 2 ? (
        <span className="lbl" style={{ flex: 'none', padding: '6px 12px' }} data-testid="notices-count">
          {count} NOTICES
        </span>
      ) : null}
      <div className="col scroll" style={{ flex: 'none', maxHeight: most }} data-testid="notices-list">
        <FailedBanner />
        <UnusedLink />
        {/* first, as it answers what was just done: not below any number of older notices */}
        <Answers />
        <LostExits />
      </div>
    </div>
  )
}

function FailedBanner() {
  const c = useStore(conn)
  if (c.state !== 'failed') return null
  return (
    <div className="banner bannerErr" style={{ flex: 'none' }} data-testid="refused-banner">
      {c.closeCode === 4403 ? 'This iPhone was revoked on the server. Unpair in Settings and pair again.' : c.error ?? 'The server refused this iPhone.'}
    </div>
  )
}

/** A pairing link was opened while this iPhone is paired (lib/openedLink.ts): it changed nothing, and nothing of it is kept. */
function UnusedLink() {
  const told = useStore(opened, (o) => !!o && 'unused' in o)
  const server = useStore(conn, (c) => c.pairing?.serverName ?? c.pairing?.url)
  if (!told) return null
  return (
    <div className="banner bannerWarn" style={{ flex: 'none', padding: '4px 0 4px 12px' }} role="alert" data-testid="link-unused">
      <span style={{ flex: 1, minWidth: 0 }}>
        {`A pairing link was opened, but this iPhone is already paired with ${server ?? 'a server'}. Nothing was changed, and the link was not kept. To pair with another server, unpair in Settings first.`}
      </span>
      <button type="button" className="iconBtn" style={{ width: 44, minHeight: 44, flex: 'none' }} onClick={() => opened.set(null)} aria-label="Dismiss" data-testid="link-unused-close">
        ✕
      </button>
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
const TABBAR = 50

function Compact({ shape, space, onSettings }: { shape: LayoutInput; space: Space; onSettings: () => void }) {
  const tab = useStore(ui, (s) => s.tab)
  const lines = headerLines(shape.width, shape.height, space, barText(useTextScale()))
  const failed = useStore(conn, (c) => c.state === 'failed')
  const chart = tab === 'chart'
  const { row, corner } = headerRows(space, lines, chart && !failed)
  const head = space.top + (corner ? 2 * row : Math.max(lines * row, cornerHeight(space)))
  // every line has its place on every tab. The symbol comes last: the chart's own title has it
  const symbol = <SymbolStrip onPress={() => ui.set((s) => ({ ...s, tab: 'chart' }))} hidden={chart} shared={lines < 3} />
  const line = (children: ReactNode) => (
    <div className="row" style={{ height: row, flex: 'none' }}>
      <div className="row headLine" style={{ flex: 1 }}>
        {children}
      </div>
    </div>
  )
  return (
    <div className="col grow">
      <PaneTop space={corner ? { ...space, tr: { ...corner, height: 2 * row } } : space} pack="flex-start" testID="compact-header">
        {lines === 1 ? (
          line(
            <>
              <ConnBadge />
              <AccountLine />
              {symbol}
              <Gear onPress={onSettings} />
            </>
          )
        ) : (
          <>
            {line(
              <>
                <ConnBadge />
                <span className="grow" />
                <Gear onPress={onSettings} />
              </>
            )}
            {line(
              <>
                <AccountLine />
                {lines === 2 ? symbol : null}
              </>
            )}
            {lines === 3 && !chart ? line(symbol) : null}
          </>
        )}
      </PaneTop>
      <Banners {...noticeRoom(shape, { x: space.left, y: 0, width: shape.width - space.left - space.right, height: shape.height }, head)} />
      <div className="col grow" style={{ '--below': `${TABBAR + 1 + space.bottom}px` }}>
        {tab === 'watch' ? <Watchlist openTab="chart" /> : null}
        {tab === 'chart' ? <ChartPanel compact corner={corner} /> : null}
        {tab === 'chain' ? <Chain /> : null}
        {tab === 'trade' ? <Ticket /> : null}
        {tab === 'account' ? <AccountScreen /> : null}
      </div>
      {/* no role="tablist": app tests see nothing inside one */}
      <nav className="tabbar" data-testid="tabbar" style={{ paddingBottom: space.bottom, paddingLeft: space.bl?.width ?? 0, paddingRight: space.br?.width ?? 0 }}>
        {TABS.map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            aria-selected={t.id === tab}
            className={t.id === tab ? 'tab tabOn' : 'tab'}
            style={{ height: TABBAR }}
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

/**
 * The followed symbol with its live price. Where the chart is a tab of its own, a tap opens it. The change in points
 * goes first, then the percentage. `hidden` keeps its place beside the account and shows nothing.
 * `shared`: a contract's long name leaves the account half the line.
 */
function SymbolStrip({ onPress, hidden, shared }: { onPress?: () => void; hidden?: boolean; shared?: boolean }) {
  const maxWidth = shared ? '50%' : undefined
  const inst = useStore(ui, (s) => s.symbol)
  const q = useQuote(inst.streamerSymbol)
  const fresh = useFresh(inst.streamerSymbol)
  useQuoteSubs([inst.streamerSymbol])
  const ch = dayChange(q)
  const tone = fresh ? dir(ch) : 'stale'
  const text = barText(useTextScale())
  const { last, change, percent } = quoteSlots(q)
  const line = (
    <>
      <span className="sym">{nameOf(inst.symbol, inst.instrumentType)}</span>
      <span className={fresh ? 'strong' : 'stale'} style={{ minWidth: slotWidth(last, 16 * text) }}>
        {last.text}
      </span>
      <span className={`stripChg ${tone}`} style={{ minWidth: slotWidth(percent, 13 * text) }}>
        {percent.text}
      </span>
      <span className={`stripChg ${tone}`} style={{ minWidth: slotWidth(change, 13 * text) }}>
        {change.text}
      </span>
    </>
  )
  if (hidden)
    return (
      <div className="drop strip" style={{ opacity: 0, maxWidth }} aria-hidden="true">
        {line}
      </div>
    )
  return onPress ? (
    <button type="button" className="drop strip" style={{ maxWidth }} onClick={onPress} data-testid="symbol-strip">
      {line}
    </button>
  ) : (
    <div className="drop strip" data-testid="symbol-strip">
      {line}
    </div>
  )
}

// ------------------------------------------------------------------ side panel (desk and split)

const SIDE_TABS: { id: SideTab | 'watch'; label: string; name: string }[] = [
  { id: 'watch', label: 'WATCH', name: 'Watchlist' },
  { id: 'ticket', label: 'TICKET', name: 'Ticket' },
  { id: 'chain', label: 'CHAIN', name: 'Option chain' },
  { id: 'positions', label: 'POS', name: 'Positions' },
  { id: 'orders', label: 'ORD', name: 'Orders' }
]

/** Trading in one pane. Where the housing makes its head deeper than the tabs, the symbol and the account stand under them. */
function SidePanel({ width, space, withWatch, withAccount }: { width: number; space: Space; withWatch?: boolean; withAccount?: boolean }) {
  const side = useStore(ui, (s) => s.side)
  const tabs = SIDE_TABS.filter((t) => withWatch || t.id !== 'watch')
  const [watch, setWatch] = useState(false)
  const current = watch && withWatch ? 'watch' : side
  const text = tabText(
    besideCorners(width, space),
    tabs.map((t) => t.label),
    barText(useTextScale())
  )
  const deep = cornerHeight(space)
  return (
    <div className="panel grow" data-testid="side-panel">
      <PaneTop space={space} testID="side-head">
        <div className="sideTabs" style={{ '--fs': text }}>
          {tabs.map((t) => (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={t.id === current}
              aria-label={t.name}
              className={t.id === current ? 'sideTab sideTabOn' : 'sideTab'}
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
        </div>
        {deep >= 2 * BAR - 4 ? (
          <div className="row headLine">
            <SymbolStrip />
          </div>
        ) : null}
        {withAccount ? (
          <div className="row headLine">
            <AccountLine />
          </div>
        ) : null}
      </PaneTop>
      <div className="col grow">
        {current === 'watch' ? <Watchlist dense /> : null}
        {current === 'ticket' ? <Ticket /> : null}
        {current === 'chain' ? <Chain wide onTrade={() => ui.set((s) => ({ ...s, side: 'ticket' }))} /> : null}
        {current === 'positions' ? (
          <>
            <AccountPicker />
            <Positions />
          </>
        ) : null}
        {current === 'orders' ? (
          <>
            <AccountPicker />
            <Orders />
          </>
        ) : null}
      </div>
    </div>
  )
}

/** The first bar of the desk and of a split: the connection, the account and Settings, beside the housing or clock. */
function DeskBar({ width, space, onSettings, withAccount }: { width: number; space: Space; onSettings: () => void; withAccount: boolean }) {
  const { height, rows } = deskBar(space)
  const brand =
    besideCorners(width, space) >= 760 ? (
      <span className="brandMark" style={{ flex: 'none', paddingLeft: 12 }}>
        Tasty Desk
      </span>
    ) : null
  const line = withAccount ? <AccountLine /> : null
  return (
    // only the corners this bar goes round itself: a deeper one is the pane's below too
    <PaneTop space={{ ...space, tl: space.tl && { ...space.tl, height: 0 }, tr: space.tr && { ...space.tr, height: 0 } }} height={height} testID="desk-bar">
      <div className="row headLine" style={rows === 1 ? { height: BAR - 1 } : undefined}>
        {brand}
        <ConnBadge />
        {rows === 1 && line ? line : <span className="grow" />}
        <Gear onPress={onSettings} />
      </div>
      {rows === 2 && line ? <div className="row headLine">{line}</div> : null}
    </PaneTop>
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

function Desk({ columns, shape, space, onSettings }: { columns: 2 | 3; shape: LayoutInput; space: Space; onSettings: () => void }) {
  const split = useStore(ui, (s) => s.desk)
  const start = useRef(split)
  const room = shape.width - space.left - space.right
  const w = deskWidths(room, columns, split)
  const drags = useMemo(() => {
    const drag = (sash: 'watch' | 'side') => (dx: number, phase: 'start' | 'move' | 'end') => {
      if (phase === 'start') start.current = ui.get().desk
      const desk: DeskSplit = dragSash(room, columns, start.current, sash, dx)
      ui.set((s) => ({ ...s, desk }))
    }
    return { watch: drag('watch'), side: drag('side') }
  }, [room, columns])
  const bar = deskBar(space).height
  const top = space.top + bar
  const side = useMemo(() => {
    const s = spaceIn(shape, { x: shape.width - space.right - w.side, y: top, width: w.side, height: shape.height - top })
    return { ...s, right: 0 }
  }, [shape, space.right, w.side, top])
  return (
    <div className="col grow" style={{ paddingBottom: space.bottom, '--below': `${space.bottom}px` }}>
      <DeskBar width={room} space={space} onSettings={onSettings} withAccount />
      <Banners {...noticeRoom(shape, { x: space.left, y: 0, width: room, height: shape.height }, top)} />
      <div className="row grow" style={{ alignItems: 'stretch' }}>
        {columns === 3 ? (
          <>
            <div className="col" style={{ width: w.watch }}>
              <Watchlist dense />
            </div>
            <Sash onDrag={drags.watch} testID="sash-watch" />
          </>
        ) : null}
        <div className="col" style={{ width: w.chart }}>
          <ChartPanel testID="chart" />
        </div>
        <Sash onDrag={drags.side} testID="sash-side" />
        <div className="col" style={{ width: w.side }}>
          <SidePanel width={w.side} space={side} withWatch={columns === 2} />
        </div>
      </div>
    </div>
  )
}

// ------------------------------------------------------------------ split across the fold

function Split({ first, second, axis, shape, fullscreen, onSettings }: { first: Rect; second: Rect; axis: 'row' | 'column'; shape: LayoutInput; fullscreen: boolean; onSettings: () => void }) {
  const a = useMemo(() => spaceIn(shape, first), [shape, first])
  const b = useMemo(() => spaceIn(shape, second), [shape, second])
  const place = (r: Rect, s: Space) => ({
    position: 'absolute' as const,
    left: r.x,
    top: r.y,
    width: r.width,
    height: r.height,
    boxSizing: 'border-box' as const,
    paddingLeft: s.left,
    paddingRight: s.right,
    paddingTop: s.top,
    paddingBottom: s.bottom,
    backgroundColor: 'var(--panel)',
    '--below': `${shape.height - r.y - r.height + s.bottom}px`
  })
  const told = useNotices()
  // a deep housing leaves the second pane's head room for the account
  const roomy = cornerHeight(b) >= 2.5 * BAR
  return (
    <div className="grow" style={{ position: 'relative', backgroundColor: 'var(--bg)' }} data-testid={`split-${axis}`}>
      <div className="col" style={place(first, a)} data-testid="segment-first">
        {fullscreen ? null : <DeskBar width={first.width - a.left - a.right} space={a} onSettings={onSettings} withAccount={!roomy} />}
        {fullscreen ? null : <Banners {...noticeRoom(shape, { ...first, x: first.x + a.left, width: first.width - a.left - a.right }, first.y + a.top + deskBar(a).height)} />}
        {fullscreen ? <ChartPanel key="full" testID="chart-full" space={{ ...a, ...(told ? NO_FOOT : { bottom: 0 }) }} /> : <ChartPanel compact={axis === 'column'} />}
        {fullscreen ? <Banners left={a.bl?.width} right={a.br?.width} height={cornerFoot(a) - a.bottom} most={noticesMost(first.height)} /> : null}
      </div>
      <div className="col" style={place(second, b)} data-testid="segment-second">
        <SidePanel width={second.width - b.left - b.right} space={{ ...b, left: 0, right: 0 }} withWatch withAccount={roomy} />
      </div>
    </div>
  )
}

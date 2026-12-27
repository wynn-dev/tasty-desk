import { isOption, nameOf } from '@tasty-desk/core/symbols'
import { filledNothing, isUnconfirmed, orderStatus } from '@tasty-desk/core/orderStatus'
import { orderListNotice } from '@tasty-desk/core/orderWords'
import { replacements } from '@tasty-desk/core/replaced'
import type { Order, Position } from '@tasty-desk/core/types'
import { iOS } from 'one/ios'
import * as UI from 'one/ui'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { brackets, lostOf } from '../lib/brackets'
import { call, conn } from '../lib/conn'
import { account, accountLive, instrumentOf } from '../lib/data'
import { dir, exactPx, money, pnl, px } from '../lib/format'
import { tradeGate } from '../lib/gate'
import { haptic } from '../lib/haptics'
import { alarms, cancelOf, intents, isOpen, replacementOf, unanswered } from '../lib/intents'
import { tail } from '../lib/orderFlow'
import { changePrice, cancelOrder, cancelBracket } from '../lib/orderEntry'
import { SETTLING_WORDS, useSettling } from '../lib/settling'
import { sent, sentTo } from '../lib/sent'
import { openContract } from '../lib/openContract'
import { bracketMates } from '../lib/orders'
import { doneStatus, donePrice, orderActions, priceName, priceOf } from '../lib/orderRows'
import { groupPositions, headingOf, totals, viewOf, type PositionView } from '../lib/pnl'
import { portfolioKey, portfolioPlace } from '../lib/portfolio'
import { exitsOf, trackOf, type Exit } from '../lib/positionTrack'
import { useQuoteBook } from '../lib/quotes'
import { selectSymbol, ui, type PortfolioPart } from '../lib/state'
import { useStore } from '../lib/store'
import { useQuoteSubs } from '../lib/subs'
import { bracketWords, orderWords, plainWords, rowWords } from '../lib/ticket'
import { pt, useTextScale } from '../lib/textScale'
import { useOrders } from '../lib/useOrders'
import { Empty } from './bits'
import { IntentNotice, UnansweredNotice } from './IntentNotice'
import { IntentOutcome } from './IntentView'
import { TallSheet } from './SheetBody'
import { useSize } from './size'

const value = (s: string) => s.replace(/—/g, '–').replace(/ · /g, ', ')
const dollars = (v?: number) => value(money(v, 0))
const profit = (v?: number) => value(pnl(v, 0))
const greek = (v?: number) => v === undefined ? '–' : String(Math.round(v)).replace('-', '−')
const tone = (v: number | undefined, stale: boolean) => stale ? 'muted' : dir(v, 0)

const NONE: Position[] = []
function usePositions() {
  const positions = useStore(account, (a) => a?.positions ?? NONE)
  const live = useStore(accountLive)
  const streaming = useStore(conn, (c) => c.state === 'ready' && c.status?.marketData === 'connected')
  useQuoteSubs(positions.map((p) => p.streamerSymbol))
  const book = useQuoteBook()
  return positions.map((p) => {
    const s = p.streamerSymbol
    return viewOf(p, book.quote(s), live && streaming && !!s && book.fresh(s))
  })
}

function Figure({ label, children }: { label: string; children: ReactNode }) {
  return <div className="col pfFigure"><span className="lbl">{label}</span><span>{children}</span></div>
}

function AccountHead({ positions, loading }: { positions: PositionView[]; loading: boolean }) {
  const [details, setDetails] = useState(false)
  const a = useStore(account)
  const live = useStore(accountLive)
  const { day, open, stale } = totals(positions, a?.closedToday)
  const old = stale || !live
  const b = a?.balances
  const who = a?.accounts.find((x) => x.accountNumber === a.accountNumber)
  const suffix = a?.accountNumber ? tail(a.accountNumber) : ''
  const powers = [['Option power', b?.derivativeBp], ['Stock power', b?.equityBp], ['Cash', b?.cash]] as const
  const figures = [['Net liquidation', b?.netLiq], ...powers, ['Day trading power', b?.dayTradingBp], ['Maintenance requirement', b?.maintenanceReq], ['Maintenance excess', b?.maintenanceExcess], ['Pending cash', b?.pendingCash]] as const
  if (loading) return <div className="col pfHead" style={{ gap: 12 }}><div className="pfPlaceholder" style={{ height: pt(36), width: '70%' }} /><div className="pfPlaceholder" style={{ height: pt(34) }} /></div>
  return (
    <>
      <button type="button" className={live ? 'pfHead' : 'pfHead muted'} onClick={() => setDetails(true)} data-testid="account-line">
        <div className="row pfWrap" style={{ columnGap: 12 }}>
          <span className="pfTotal" aria-label={'Net liquidation ' + value(money(b?.netLiq))} data-testid="net-liq">{dollars(b?.netLiq)}</span>
          <div className="row pfWrap" style={{ gap: 6 }}>
            <span className={'pfMain ' + tone(day, old)} data-testid={old ? 'day-pl-stale' : 'day-pl'}>{profit(day)}</span>
            <span className="muted">{a && a.accounts.length > 1 ? 'today ' + suffix : 'today'}</span>
          </div>
        </div>
        <div className="row pfWrap" style={{ columnGap: 18 }}>
          {powers.map(([k, v]) => <Figure key={k} label={k}>{dollars(v)}</Figure>)}
        </div>
      </button>
      {details ? (
        <TallSheet open title={(who?.nickname || 'Account') + ' ' + suffix} share={0.76} onClose={() => setDetails(false)} testID="account-details">
          <div className="col" style={{ padding: '6px 18px 22px' }}>
            {who ? <span className="muted">{[who.accountType, who.marginOrCash, who.authorityLevel].filter(Boolean).join(', ')}</span> : null}
            {figures.map(([k, v]) => <div key={k} className="row pfDetail"><span className="muted">{k}</span><span className={live ? '' : 'muted'}>{value(money(v))}</span></div>)}
            <div className="row pfDetail"><span className="muted">Day P/L</span><span className={tone(day, old)}>{value(pnl(day))}</span></div>
            <div className="row pfDetail"><span className="muted">Open P/L</span><span className={tone(open, old)}>{value(pnl(open))}</span></div>
            {b?.updatedAt ? <span className="muted">{new Date(b.updatedAt).toLocaleString()}</span> : null}
          </div>
        </TallSheet>
      ) : null}
    </>
  )
}

/** An unconfirmed size stays the server's last report, even after the refresh. */
function PendingSize({ symbol }: { symbol: string }) {
  const state = useSettling(symbol)
  const [show, setShow] = useState(false)
  useEffect(() => {
    const spin = setTimeout(() => setShow(true), 300)
    return () => clearTimeout(spin)
  }, [])
  return state === 'late' ? <span className="muted">{SETTLING_WORDS.late}</span> : <span aria-label="Size unconfirmed" style={{ width: 18 }}>{show ? <UI.Spinner size="regular" /> : null}</span>
}

function Track({ row, exits }: { row: PositionView; exits: Exit[] }) {
  const { average, mark, ticks } = trackOf(row.p.averageOpenPrice, row.mark, exits)
  return (
    <div className="pfTrack" aria-hidden="true">
      <div className="pfLine" />
      {average !== undefined && mark !== undefined ? <div className="pfGain" style={{ left: Math.min(average, mark) + '%', width: Math.abs(average - mark) + '%', backgroundColor: row.stale || row.open === undefined ? 'var(--muted)' : row.open < 0 ? 'var(--down)' : 'var(--up)' }} /> : null}
      {average !== undefined ? <div className="pfTick" style={{ left: average + '%' }} /> : null}
      {ticks.map((tick) => <div className="pfTick" key={tick.id} style={{ left: tick.at + '%', backgroundColor: row.stale ? 'var(--muted)' : tick.kind === 'Stop' ? 'var(--down)' : 'var(--up)' }} />)}
      {mark !== undefined ? <div className="pfDot" style={{ left: mark + '%', backgroundColor: row.stale ? 'var(--muted)' : 'var(--text)' }} /> : null}
    </div>
  )
}

function sizeOf(p: Position) {
  const unit = p.instrumentType === 'Equity' ? 'share' : 'contract'
  return p.quantity < 0 ? String(-p.quantity) + ' short' : p.quantity + ' ' + unit + (p.quantity === 1 ? '' : 's')
}

function Positions({ positions, width }: { positions: PositionView[]; width: number }) {
  const a = useStore(account)
  const live = useStore(accountLive)
  const c = useStore(conn)
  const followed = sentTo(useStore(brackets), c.pairing?.serverId, c.status?.env)
  const { working } = useOrders()
  const known = useStore(intents)
  const { maybeReplacedBy } = replacements({ orders: a?.orders ?? [], intents: known })
  return (
    <div className="col" data-testid="positions">
      {!positions.length ? <iOS.ContentUnavailableView title="No positions" systemImage="briefcase" actions={[]} style={{ height: 210 }} /> : null}
      {groupPositions(positions).map((g) => {
        const heading = headingOf(g)
        return (
          <div key={g.underlying} className="col">
            {g.rows.length > 1 ? (
              <button type="button" className="row pfGroup pfWrap" disabled={!heading} onClick={() => heading && selectSymbol(heading, 'chart')} data-testid={'held-' + g.underlying}>
                <span className="strong">{g.underlying}</span><span>Δ {greek(g.delta)}</span><span>θ {greek(g.theta)}</span>
                <span className={tone(g.open, g.stale)}>{profit(g.open)} open</span><span className={tone(g.day, g.stale)}>{profit(g.day)} day</span>
              </button>
            ) : null}
            {g.rows.map((v, n) => {
              const { p, mark, stale, open, day } = v
              const name = nameOf(p.symbol, p.instrumentType)
              const { exits, warning } = exitsOf(p, working, followed, (o) => !!maybeReplacedBy(o))
              const avg = value(px(p.averageOpenPrice))
              const now = value(px(mark))
              const exitText = (kind: Exit['kind']) => exits.filter((e) => e.kind === kind).map((e) => kind + ' ' + (e.price === undefined ? 'unknown' : exactPx(e.price)) + ' ' + e.state)
              const label = [name, sizeOf(p), p.stale && 'Size unconfirmed', warning, ...exitText('Stop'), 'average ' + avg, 'now ' + now, ...exitText('Target'), 'open ' + profit(open), 'day ' + profit(day), 'delta ' + greek(v.delta), isOption(p.instrumentType) && 'theta ' + greek(v.theta)].filter(Boolean).join(', ')
              const testID = 'held-' + g.underlying + '-' + n
              return (
                <button key={p.key} type="button" className={live ? 'pfPosition' : 'pfPosition muted'} aria-label={label} data-testid={testID} onClick={() => openPosition(p)}>
                  <div className="row pfWrap" style={{ columnGap: 8 }}>
                    <span className="pfMain">{name}</span>
                    <span className="muted">{sizeOf(p)}</span>
                    {p.stale ? <PendingSize symbol={p.symbol} /> : null}
                    {warning ? <span className={live && warning === 'Stop lost' ? 'down' : 'muted'}>{warning}</span> : null}
                    <span className="grow" />
                    {width >= 440 ? <span className="muted">Δ {greek(v.delta)}{isOption(p.instrumentType) ? '   θ ' + greek(v.theta) : ''}</span> : null}
                    <span className={'pfMain ' + tone(open, stale)}>{profit(open)}</span>
                  </div>
                  <div className="row pfWrap" style={{ columnGap: 6 }}>
                    <span className="muted pfPrice">{avg}</span>
                    <Track row={v} exits={exits} />
                    <span className={stale ? 'muted pfPrice' : 'pfPrice'} style={{ textAlign: 'right' }}>{now}</span>
                    <span className={'pfDay ' + tone(day, stale)}>{profit(day)}</span>
                  </div>
                </button>
              )
            })}
          </div>
        )
      })}
    </div>
  )
}
function openPosition(p: Position) {
  if (openContract(p, (input) => call('symbols.resolve', { input }))) haptic.select()
  else if (p.streamerSymbol) selectSymbol(instrumentOf({ symbol: p.symbol, instrumentType: p.instrumentType, streamerSymbol: p.streamerSymbol }))
}
/** What this phone sent this server, and has not heard the result of since it was opened. */
function useUnanswered() {
  const sends = useStore(sent)
  const known = useStore(intents)
  const serverId = useStore(conn, (c) => c.pairing?.serverId)
  const env = useStore(conn, (c) => c.status?.env)
  return unanswered(sends, known, serverId, env)
}

/** Server alarms, and the order actions that need the owner. */
function Unresolved() {
  const list = useStore(intents)
  const alarmList = useStore(alarms)
  const deviceId = useStore(conn, (c) => c.device?.id)
  const waiting = useUnanswered()
  return (
    <>
      {alarmList.map((a) => (
        <div key={`${a.time}:${a.message}`} className={`banner ${a.level === 'critical' ? 'bannerErr' : 'bannerWarn'}`} data-testid="alarm">
          <span className="grow">
            {a.accountNumber ? `${tail(a.accountNumber)} · ` : ''}
            {plainWords(a.message)}
          </span>
          <button type="button" className="iconBtn" aria-label="Dismiss" onClick={() => alarms.set((l) => l.filter((x) => x !== a))}>
            ✕
          </button>
        </div>
      ))}
      {list
        .filter((i) => isOpen(i, deviceId))
        .map((i) => (
          <IntentNotice key={i.id} intent={i} testID={`intent-${i.id}`} />
        ))}
      {waiting.map((a) => (
        <UnansweredNotice key={a.id} sent={a} />
      ))}
    </>
  )
}

/** The cancel of an order, followed until the order is done. */
function CancelState({ order }: { order: Order }) {
  const i = useStore(intents, (l) => cancelOf(l, order))
  return i ? <IntentOutcome intent={i} testID={`cancel-${order.id}`} /> : null
}

/** That its bracket has no such exit any more, until the notice of it is dismissed. */
function LostState({ order }: { order: Order }) {
  const list = useStore(brackets)
  const serverId = useStore(conn, (c) => c.pairing?.serverId)
  const env = useStore(conn, (c) => c.status?.env)
  return lostOf(sentTo(list, serverId, env), order).map((words) => (
    <span key={words} className="down" style={{ fontSize: pt(11), fontWeight: 600 }} data-testid={`lost-${order.id}`}>
      {words}
    </span>
  ))
}

/** The buttons of an opened order: side by side, under each other when the text needs the room. */
const ACTION = { flex: '1 0 auto', minHeight: 44 } as const

export function Orders({ testID = 'orders' }: { testID?: string }) {
  const a = useStore(account)
  const c = useStore(conn)
  const gate = tradeGate(c)
  const warning = orderListNotice(c.status, a?.accountNumber)
  /** the working order opened in place, by a tap */
  const [opened, setOpened] = useState<string>()
  const known = useStore(intents)
  const orders = a?.orders ?? []
  const { working, done: over } = useOrders()
  const { maybeReplacedText } = replacements({ orders, intents: known })
  const done = over.slice(0, 50).map((o) => ({ o, replacement: replacementOf(o, { orders, intents: known }) }))
  return (
    <div className="col" data-testid={testID}>
      {warning ? <div className="banner bannerWarn">{warning}</div> : null}
      <Unresolved />
      {gate.modifyReason && working.length ? <div className="banner bannerWarn">{gate.modifyReason}</div> : null}
      <span className="lbl" style={{ padding: '10px 12px 4px' }}>
        Working · {working.length}
      </span>
      {!working.length ? <Empty>No working orders.</Empty> : null}
      {working.map((o) => {
        const mates = bracketMates(o, working)
        const price = priceOf(o, known)
        const open = opened === o.id
        const can = orderActions(o, gate.canModify)
        const row = (
          <div className="tr" style={{ minHeight: 48, gap: 10, flexWrap: 'wrap', justifyContent: 'flex-end' }} data-testid={`order-${o.id}`}>
            <div className="col" style={{ flex: `1 1 ${pt(130)}`, gap: 1 }}>
              <button
                type="button"
                className="col"
                style={{ gap: 1, padding: '6px 0', textAlign: 'left', justifyContent: 'center', minHeight: 47, border: 0, backgroundColor: 'transparent', color: 'inherit' }}
                aria-expanded={open}
                data-testid={`open-${o.id}`}
                onClick={() => {
                  haptic.select()
                  setOpened(open ? undefined : o.id)
                }}
              >
                <span style={{ fontSize: pt(12.5), fontWeight: 600 }}>{orderWords(o)}</span>
                <span className="faint" style={{ fontSize: pt(10.5) }}>
                  {rowWords(o, maybeReplacedText(o))}
                </span>
                {o.complexOrderId ? (
                  <span className="faint" style={{ fontSize: pt(10.5) }}>
                    {bracketWords(o, mates)}
                  </span>
                ) : null}
              </button>
              <LostState order={o} />
              <CancelState order={o} />
            </div>
            <button type="button" className="chip" style={{ margin: '6px 0', whiteSpace: 'normal', maxWidth: '100%' }} disabled={!can.change} onClick={() => changePrice(o)} aria-label={priceName(o, price)} data-testid={`price-${o.id}`}>
              {price}
            </button>
            {open ? (
              <div className="row" style={{ flex: '1 0 100%', gap: 8, flexWrap: 'wrap', paddingBottom: 10 }}>
                <button type="button" className="btn" style={ACTION} disabled={!can.change} onClick={() => changePrice(o)} data-testid={`change-${o.id}`}>
                  Change price
                </button>
                <button type="button" className="btn btnDanger" style={ACTION} disabled={!can.cancel} onClick={() => cancelOrder(o)} data-testid={`cancel-order-${o.id}`}>
                  Cancel order
                </button>
                {can.bracket ? (
                  <button type="button" className="btn btnDanger" style={ACTION} disabled={can.bracket === 'off'} onClick={() => cancelBracket(o)} data-testid={`cancel-bracket-${o.id}`}>
                    Cancel bracket
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>
        )
        return gate.canModify && (o.cancellable || o.complexOrderId) ? (
          <UI.Swipeable.Root key={o.id}>
            {row}
            <UI.Swipeable.Actions edge="trailing">
              {o.complexOrderId ? (
                <UI.Swipeable.Action destructive onAction={() => cancelBracket(o)}>
                  Cancel bracket
                </UI.Swipeable.Action>
              ) : null}
              {o.cancellable ? (
                <UI.Swipeable.Action destructive onAction={() => cancelOrder(o)}>
                  Cancel
                </UI.Swipeable.Action>
              ) : null}
            </UI.Swipeable.Actions>
          </UI.Swipeable.Root>
        ) : (
          <div key={o.id}>{row}</div>
        )
      })}
      <span className="lbl" style={{ padding: '14px 12px 4px' }}>
        Filled and closed today
      </span>
      {!done.length ? <Empty>Nothing yet.</Empty> : null}
      {done.map(({ o, replacement }) => (
        // flex none: with a minHeight of its own, a row would shrink to it under its text once the list is longer than the screen
        <div key={o.id} className="tr" style={{ flex: 'none', minHeight: 42, gap: 10 }} data-testid={`done-${o.id}`}>
          <div className="col" style={{ flex: 1, gap: 1, paddingTop: 5, paddingBottom: 5 }}>
            <span style={{ fontSize: pt(12.5) }}>{orderWords(o)}</span>
            <span className="faint" style={{ fontSize: pt(10.5) }}>
              #{o.id} · {!o.orderType && 'TYPE UNKNOWN · '}{doneStatus(o, replacement?.text)}
            </span>
            <LostState order={o} />
            <CancelState order={o} />
          </div>
          <span className={orderStatus(o) === 'Filled' && !isUnconfirmed(o) ? 'strong' : 'muted'} style={{ flex: 'none', maxWidth: '50%', fontSize: pt(12) }}>
            {replacement ? `${filledNothing(o) ? 'Was' : 'Fill'} ${donePrice(o, known)}` : donePrice(o, known)}
          </span>
        </div>
      ))}
    </div>
  )
}

type Place = ReturnType<typeof portfolioPlace>

function List({ place, part, children }: { place: Place; part: PortfolioPart; children: ReactNode }) {
  const scroller = useRef<{ scrollTo(o: { x: number; y: number; animated: boolean }): void } | null>(null)
  const restoring = useRef(true)
  const offset = useRef(place.place[part])
  useEffect(() => () => place.scroll(part, offset.current), [place, part])
  return (
    <UI.Scroll
      ref={scroller as never}
      style={{ flex: 1 }}
      onContentLayout={() => {
        if (restoring.current && offset.current > 0) scroller.current?.scrollTo({ x: 0, y: offset.current, animated: false })
      }}
      onScroll={(e) => {
        if (e.phase === 'drag-start' || e.phase === 'scroll-to-top') restoring.current = false
        if (restoring.current) return
        offset.current = Math.max(0, Math.min(e.offset.y, e.content.height - e.viewport.height))
        if (e.phase === 'drag-end' || e.phase === 'momentum-end' || e.phase === 'scroll-to-top') place.scroll(part, offset.current)
      }}
    >
      {children}
    </UI.Scroll>
  )
}

export function AccountScreen() {
  const a = useStore(account)
  const c = useStore(conn)
  const id = portfolioKey(c.pairing?.serverId, c.status?.env, a?.accountNumber)
  return <Portfolio key={id} id={id} />
}

function Portfolio({ id }: { id?: string }) {
  const a = useStore(account)
  const [place] = useState(() => portfolioPlace(id))
  const [part, setPart] = useState(place.place.part)
  const ref = useRef<HTMLDivElement | null>(null)
  const { w, h } = useSize(ref)
  const scale = useTextScale()
  const loading = !a || a.loaded === false && !a.balances && !a.positions.length && !a.orders.length
  const positions = usePositions()
  const choice = useStore(ui, (s) => s.portfolio)
  const previous = useRef(choice)
  useEffect(() => {
    if (previous.current !== choice) {
      previous.current = choice
      place.select(choice)
      setPart(choice)
    }
  }, [choice, place])
  const header = (
    <>
      <AccountHead positions={positions} loading={loading} />
      <div style={{ padding: '2px 14px 6px', flex: 'none' }}>
        <iOS.Picker
          label="Portfolio" selection={part} testID="portfolio-switch" style={{ height: 44 }}
          swiftStyle={{ pickerStyle: 'segmented' }}
          onSelectionChange={(next) => {
            if (next !== 'positions' && next !== 'orders') return
            haptic.select()
            place.select(next)
            setPart(next)
            ui.set((s) => ({ ...s, portfolio: next }))
          }}
        >
          <iOS.Text text="Positions" swiftStyle={{ tag: 'positions' }} />
          <iOS.Text text="Orders" swiftStyle={{ tag: 'orders' }} />
        </iOS.Picker>
      </div>
    </>
  )
  const small = h > 0 && (h < 320 * scale || w < 310 * scale)
  return (
    <div className="col grow" ref={ref}>
      {!small ? header : null}
      <List key={part} part={part} place={place}>
        {small ? header : null}
        {loading ? [0, 1, 2].map((n) => <div key={n} className="pfPosition"><div className="pfPlaceholder" style={{ height: pt(20), width: '52%' }} /><div className="pfPlaceholder" style={{ height: pt(14) }} /></div>) :
          part === 'positions' ? <Positions positions={positions} width={w / scale} /> : <Orders />}
      </List>
    </div>
  )
}

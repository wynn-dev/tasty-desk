import { isOption, nameOf } from '@tasty-desk/core/symbols'
import { filledNothing, isUnconfirmed, orderStatusText } from '@tasty-desk/core/orderStatus'
import { leftOf, orderListNotice, doubtText } from '@tasty-desk/core/orderWords'
import { replacements } from '@tasty-desk/core/replaced'
import type { Order, Position } from '@tasty-desk/core/types'
import { iOS } from 'one/ios'
import * as UI from 'one/ui'
import { useEffect, useRef, useState, type ComponentRef, type ReactNode, type RefObject } from 'react'
import { alertsToShow, removeAlerts, seenAlert, useAlerts, useAlertsLocked } from '../lib/alerts'
import { orderToShow } from '../lib/nav'
import { brackets, lostOf } from '../lib/brackets'
import { call, conn } from '../lib/conn'
import { account, accountLive, instrumentOf } from '../lib/data'
import { dir, exactPx, money, pnl, px } from '../lib/format'
import { tradeGate } from '../lib/gate'
import { haptic } from '../lib/haptics'
import { alarms, cancelOf, intents, isOpen, replacementOf, unanswered } from '../lib/intents'
import { tail } from '../lib/orderFlow'
import { changePrice, cancelOrder, cancelBracket, closePosition, openPosition, positionOffer, useWhyNoClose } from '../lib/orderEntry'
import { SETTLING_WORDS, useSettling } from '../lib/settling'
import { sent, sentTo } from '../lib/sent'
import { openContract } from '../lib/openContract'
import { bracketMates, selectAccount, ticketPhase } from '../lib/orders'
import { doneStatus, donePrice, orderActions, priceHeld, priceName, priceOf } from '../lib/orderRows'
import { groupPositions, headingOf, totals, viewOf, type PositionView } from '../lib/pnl'
import { besidePosition, portfolioKey, portfolioPlace, portfolioToShow, positionSymbol, titleFigures } from '../lib/portfolio'
import { exitsOf, trackOf, type Exit } from '../lib/positionTrack'
import { useQuoteBook } from '../lib/quotes'
import { selectSymbol, ui, type PortfolioPart } from '../lib/state'
import { useStore } from '../lib/store'
import { useQuoteSubs } from '../lib/subs'
import { bracketWords, orderWords, plainWords, rowWords, tifWords } from '../lib/ticket'
import { pt, useTextScale } from '../lib/textScale'
import { useOrders } from '../lib/useOrders'
import { orderStream, orderDistance } from '../lib/orderDistance'
import { IntentNotice, UnansweredNotice } from './IntentNotice'
import { IntentOutcome } from './IntentView'
import { useRail } from './Page'
import { TallSheet } from './SheetBody'
import { windowShape } from './reserve'
import { useSize } from './size'
import { useDark } from './theme'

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
  const book = useQuoteBook()
  return positions.map((p) => {
    const s = p.streamerSymbol
    return viewOf(p, book.quote(s), live && streaming && !!s && book.fresh(s))
  })
}

function Figure({ label, children }: { label: string; children: ReactNode }) {
  return <div className="col pfFigure"><span className="lbl">{label}</span><span>{children}</span></div>
}

type HeadProps = { inBar: boolean; details: boolean; onDetails: (open: boolean) => void }

/** Quotes update the native title's contents without reconfiguring its buttons. */
export function AccountTitle({ room, onDetails }: Pick<HeadProps, 'onDetails'> & { room: number }) {
  const a = useStore(account)
  const live = useStore(accountLive)
  const { day, stale } = totals(usePositions(), a?.closedToday)
  const net = a?.balances?.netLiq
  const suffix = a?.accountNumber && a.accounts.length > 1 ? tail(a.accountNumber) : ''
  const fit = titleFigures(room, !!suffix, useTextScale(), net, day)
  const old = stale || !live
  const dark = useDark()
  const label = 'Portfolio' + (suffix ? ' ' + suffix : '') + ', net liquidation ' + value(money(net)) + ', ' + profit(day) + ' today' + (old ? ', stale' : '')
  return (
    <button
      type="button"
      className={dark ? 'td bare pfTitle' : 'td td-light bare pfTitle'}
      style={{ width: room }}
      aria-label={label}
      onClick={() => onDetails(true)}
      disabled={!a}
      data-testid={old ? 'day-pl-stale' : 'day-pl'}
    >
      <div className={fit.stacked ? 'col' : 'row'} style={{ columnGap: 8 }}>
        <span className={live ? '' : 'muted'} style={{ fontSize: fit.total, fontWeight: 600 }} data-testid="net-liq">{dollars(net)}</span>
        <div className="row" style={{ gap: 4 }}>
          <span className={tone(day, old)} style={{ fontSize: fit.daily, minWidth: fit.slot, textAlign: fit.stacked ? 'left' : 'right', fontWeight: 600 }}>{profit(day)}</span>
          {fit.showToday ? <span className="muted" style={{ fontSize: fit.caption }}>today</span> : null}
          {suffix ? <span className="muted" style={{ fontSize: fit.caption, flex: 'none' }}>{suffix}</span> : null}
        </div>
      </div>
    </button>
  )
}

function AccountHead({ positions, loading, inBar, details, onDetails }: HeadProps & { positions: PositionView[]; loading: boolean }) {
  const top = useRail() || inBar ? 0 : 12
  const a = useStore(account)
  const live = useStore(accountLive)
  const { day, open, stale } = totals(positions, a?.closedToday)
  const old = stale || !live
  const b = a?.balances
  const who = a?.accounts.find((x) => x.accountNumber === a.accountNumber)
  const suffix = a?.accountNumber ? tail(a.accountNumber) : ''
  const powers = [['Option power', b?.derivativeBp], ['Stock power', b?.equityBp], ['Cash', b?.cash]] as const
  const figures = [['Net\u00a0liquidation', b?.netLiq], ...powers, ['Day trading power', b?.dayTradingBp], ['Maintenance requirement', b?.maintenanceReq], ['Maintenance excess', b?.maintenanceExcess], ['Pending cash', b?.pendingCash]] as const
  if (loading) return (
    <div className="col pfHead" style={{ gap: 12, paddingTop: top }}>
      {inBar ? null : <div className="pfPlaceholder" style={{ height: pt(36), width: '70%' }} />}
      <div className="pfPlaceholder" style={{ height: pt(34) }} />
    </div>
  )
  return (
    <>
      <button type="button" className={live ? 'pfHead' : 'pfHead muted'} style={{ paddingTop: top }} onClick={() => onDetails(true)} data-testid={inBar ? 'account-line' : old ? 'day-pl-stale' : 'day-pl'}>
        {inBar ? null : (
          <div className="row pfWrap" style={{ columnGap: 12 }}>
            <span className="pfTotal" aria-label={'Portfolio, net liquidation ' + value(money(b?.netLiq))} data-testid="net-liq">{dollars(b?.netLiq)}</span>
            <div className="row pfWrap" style={{ gap: 6 }}>
              <span className={'pfMain ' + tone(day, old)} style={{ minWidth: pt(70), textAlign: 'right' }}>{profit(day)}</span>
              <span className="muted">{a && a.accounts.length > 1 ? 'today ' + suffix : 'today'}</span>
            </div>
          </div>
        )}
        <div className="row pfWrap" style={{ columnGap: 18 }}>
          {powers.map(([k, v]) => <Figure key={k} label={k}>{dollars(v)}</Figure>)}
        </div>
      </button>
      {details ? (
        <TallSheet open title={(who?.nickname || 'Account') + ' ' + suffix} share={0.76} onClose={() => onDetails(false)} testID="account-details">
          <div className="col" style={{ padding: '6px 18px 22px' }}>
            {who ? <span className="muted">{[who.accountType, who.marginOrCash, who.authorityLevel].filter(Boolean).join(', ')}</span> : null}
            {figures.map(([k, v]) => <div key={k} className="row pfDetail"><span className="muted" style={{ flex: 'none', maxWidth: '100%' }}>{k}</span><span className={live ? '' : 'muted'}>{value(money(v))}</span></div>)}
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
function PendingSize() {
  const [show, setShow] = useState(false)
  useEffect(() => {
    const spin = setTimeout(() => setShow(true), 300)
    return () => clearTimeout(spin)
  }, [])
  return <div aria-label="Size unconfirmed" style={{ width: 18, height: 18 }}>{show ? <UI.Spinner size="regular" color="#9a9a9e" /> : null}</div>
}

function LateSize({ symbol }: { symbol: string }) {
  return useSettling(symbol) === 'late' ? <span className="muted">{SETTLING_WORDS.late}</span> : null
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
  const [expanded, setExpanded] = useState<string>()
  const stacked = width < 265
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
              const { exits, warning } = exitsOf(p, working, followed, (o) => !!maybeReplacedBy(o) || !!orderListNotice(c.status, p.accountNumber))
              const avg = value(px(p.averageOpenPrice))
              const now = value(px(mark))
              const exitText = (kind: Exit['kind']) => exits.filter((e) => e.kind === kind).map((e) => kind + ' ' + (e.price === undefined ? 'unknown' : exactPx(e.price)) + ' ' + e.state)
              const label = [name, sizeOf(p), p.stale && 'Size unconfirmed', warning, ...exitText('Stop'), 'average ' + avg, 'now ' + now, ...exitText('Target'), 'open ' + profit(open), 'day ' + profit(day), 'delta ' + greek(v.delta), isOption(p.instrumentType) && 'theta ' + greek(v.theta)].filter(Boolean).join(', ')
              const testID = 'held-' + g.underlying + '-' + n
              const daily = <span className={'pfDay ' + tone(day, stale)}>{profit(day)}</span>
              return (
                <div key={p.key} className={expanded === p.key ? 'pfBlock pfOpen' : 'pfBlock'}>
                <button type="button" className={live ? 'pfPosition' : 'pfPosition muted'} aria-label={label} aria-expanded={expanded === p.key} data-testid={testID} onClick={() => {
                  haptic.select()
                  const opening = expanded !== p.key
                  setExpanded(opening ? p.key : undefined)
                  const beside = opening && besidePosition(p, windowShape.get())
                  if (beside) selectSymbol(beside)
                }}>
                  <div className="row pfWrap" style={{ columnGap: 8 }}>
                    <div className="row pfWrap" style={{ flex: '1 1 92px', columnGap: 8 }}>
                      <span className="pfMain">{name}</span>
                      <span className={p.stale || !live ? 'muted' : 'pfSize'}>{sizeOf(p)}</span>
                      {p.stale ? <PendingSize /> : null}
                      {warning ? <span className={live && warning === 'Stop lost' ? 'down' : 'muted'}>{warning}</span> : null}
                    </div>
                    {width >= 440 ? <span className="muted">Δ {greek(v.delta)}{isOption(p.instrumentType) ? '   θ ' + greek(v.theta) : ''}</span> : null}
                    <div className="col" style={{ marginLeft: 'auto', alignItems: 'flex-end' }}>
                      <span className={'pfMain ' + tone(open, stale)}>{profit(open)}</span>
                      {stacked ? daily : null}
                    </div>
                  </div>
                  <div className="row pfWrap" style={{ columnGap: 6 }}>
                    <span className="muted pfPrice">{avg}</span>
                    <Track row={v} exits={exits} />
                    <span className={stale ? 'muted pfPrice' : 'pfPrice'} style={{ textAlign: 'right' }}>{now}</span>
                    {stacked ? null : daily}
                  </div>
                  {p.stale ? <LateSize symbol={p.symbol} /> : null}
                </button>
                {expanded === p.key ? <PositionDetail row={v} working={working} exits={exits} id={testID} /> : null}
                </div>
              )
            })}
          </div>
        )
      })}
    </div>
  )
}
export function PositionDetail({ row, working, exits, id }: { row: PositionView; working: readonly Order[]; exits: Exit[]; id: string }) {
  const { p } = row
  const offered = positionOffer(p, working)
  const whyNoClose = useWhyNoClose(p)
  const c = useStore(conn)
  const live = useStore(accountLive)
  const gate = tradeGate(c)
  const known = useStore(intents)
  const instrument = positionSymbol(p)
  function options() {
    if (openContract(p, (input) => call('symbols.resolve', { input }))) return
    if (instrument) ui.set((s) => ({ ...s, symbol: instrument, contract: undefined, tab: 'options', chainMode: 'chain' }))
  }
  return (
    <div className="col pfMore">
      <div className={row.stale ? 'row pfWrap muted' : 'row pfWrap'} style={{ columnGap: 18 }}>
        <Figure label="Value">{dollars(row.value)}</Figure>
        <Figure label="Delta">{greek(row.delta)}</Figure>
        {isOption(p.instrumentType) ? <Figure label="Theta">{greek(row.theta)}</Figure> : null}
      </div>
      {offered.kind === 'orders' ? offered.orders.map((o) => {
        const exit = exits.find((e) => e.order.id === o.id)
        return (
          <div className={live ? 'row pfWrap' : 'row pfWrap muted'} style={{ gap: 8 }} key={o.id}>
            <div className="col" style={{ flex: '1 1 124px' }}>
              <span>{exit ? exit.kind : legs(o)} {value(priceHeld(o, known))}</span>
              <span className="muted">{exit ? (p.quantity < 0 ? 'Buy ' : 'Sell ') + (o.legs[0].quantity ? leftOf(o, o.legs[0]) : '–') + ', ' + exit.state.toLowerCase() : orderStatusText(o)}</span>
            </div>
            <OrderActions order={o} compact />
          </div>
        )
      }) : null}
      {c.tradeKey === 'setup' ? <span className="muted">Turn on the trade key</span> : null}
      <div className="row pfWrap" style={{ gap: 7 }}>
        {offered.kind === 'orders' ? null : whyNoClose === undefined ? (
          <button type="button" className="pfAction accent" data-testid={id + '-close'} onClick={() => closePosition(p)}>
            Close {nameOf(p.symbol, p.instrumentType)}
          </button>
        ) : (
          <button type="button" className="pfAction" disabled={!live || !gate.canPreview || offered.kind === 'updating'} data-testid={id + '-trade'} onClick={() => openPosition(p, working)}>
            Trade {nameOf(p.symbol, p.instrumentType)}
          </button>
        )}
        <button type="button" className="pfAction" disabled={!instrument} data-testid={id + '-chart'} onClick={() => instrument && selectSymbol(instrument, 'chart')}>Chart</button>
        <button type="button" className="pfAction" disabled={!instrument && !isOption(p.instrumentType)} data-testid={id + '-options'} onClick={options}>Options</button>
      </div>
    </div>
  )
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
      {list
        .filter((i) => isOpen(i, deviceId))
        .sort((a, b) => Number(b.outcome === 'unknown' && !b.gone) - Number(a.outcome === 'unknown' && !a.gone))
        .map((i) => (
          <IntentNotice key={i.id} intent={i} testID={`intent-${i.id}`} />
        ))}
      {waiting.map((a) => (
        <UnansweredNotice key={a.id} sent={a} />
      ))}
      {alarmList.map((a) => (
        <div key={`${a.time}:${a.message}`} className={`banner ${a.level === 'critical' ? 'bannerErr' : 'bannerWarn'}`} data-testid="alarm">
          <span className="grow">
            {a.accountNumber ? `${tail(a.accountNumber)}, ` : ''}
            {plainWords(a.message)}
          </span>
          <button type="button" className="iconBtn" aria-label="Dismiss" onClick={() => alarms.set((l) => l.filter((x) => x !== a))}>
            Dismiss
          </button>
        </div>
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
      {value(words)}
    </span>
  ))
}

function OrderActions({ order: o, compact = false }: { order: Order; compact?: boolean }) {
  const gate = tradeGate(useStore(conn))
  const can = orderActions(o, gate.canModify)
  return (
    <div className="row pfWrap" style={{ gap: 7 }}>
      <button type="button" className="pfAction" disabled={!can.change} onClick={() => changePrice(o)} data-testid={'change-' + o.id}>
        {compact ? 'Change' : 'Change price'}
      </button>
      <button type="button" className="pfAction down" disabled={!can.cancel} onClick={() => cancelOrder(o)} data-testid={'cancel-order-' + o.id}>
        {compact ? 'Cancel' : 'Cancel order'}
      </button>
      {!compact && can.bracket ? (
        <button type="button" className="pfAction down" disabled={can.bracket === 'off'} onClick={() => cancelBracket(o)} data-testid={'cancel-bracket-' + o.id}>Cancel bracket</button>
      ) : null}
    </div>
  )
}

const legs = (o: Order) => orderWords(o).replace(/\b(BUY|SELL)( OPEN| CLOSE)? (?=\d|\?)/g, (_, side, action) =>
  (side === 'BUY' ? 'Buy' : 'Sell') + (action ? action.toLowerCase() : '') + ' ')

const headline = (o: Order) => o.legs.length === 1 && !o.missingLegs?.length ? legs(o).replace(/^(Buy|Sell) (open|close) /, '$1 ') : legs(o)

function Ring({ progress }: { progress?: number }) {
  const tint = useDark() ? '#e8a93a' : '#8f5e07'
  return (
    <div className="pfRing" aria-hidden="true">
      {progress !== undefined ? (
        <iOS.Gauge value={progress} label="" style={{ width: 56, height: 56, position: 'absolute', top: -15, left: -15 }}
          swiftStyle={{ gaugeStyle: 'accessoryCircularCapacity', tint, scaleEffectWithSAndAnchor: { s: 0.46, anchor: 'center' } }} />
      ) : <div className="pfBlankRing" />}
    </div>
  )
}

function OrderFacts({ order: o, working }: { order: Order; working: readonly Order[] }) {
  return (
    <div className="col" style={{ gap: 5 }}>
      <span>{'Order #' + o.id + ', account ' + tail(o.accountNumber)}</span>
      {o.replacesOrderId ? <span>{'Changed from ' + o.replacesOrderId}</span> : null}
      {o.complexOrderId ? <span>{value(bracketWords(o, bracketMates(o, working)))}</span> : null}
    </div>
  )
}

function PriceAlerts() {
  const dark = useDark()
  const list = useAlerts()
  const locked = useAlertsLocked()
  const [failed, setFailed] = useState<string>()
  const [removing, setRemoving] = useState<string>()
  const alerts = alertsToShow(list)
  if (!alerts.length && !failed) return null
  async function remove(id: string) {
    setFailed(undefined)
    setRemoving(id)
    try {
      await removeAlerts([id])
      seenAlert(id)
    } catch (e) {
      setFailed((e as Error).message)
    } finally {
      setRemoving(undefined)
    }
  }
  return (
    <>
      <span className="pfSection">Alerts</span>
      {failed ? <span className="down" style={{ padding: '4px 18px' }}>{failed}</span> : null}
      {alerts.map((a) => (
        <div key={a.id} className="row pfWrap" style={{ padding: '3px 18px', gap: 8 }} data-testid={'alert-' + a.id}>
          <button type="button" className="row pfLabel" onClick={() => {
            seenAlert(a.id)
            selectSymbol(instrumentOf(a), 'chart')
          }}>
            <iOS.Image systemName={a.reached ? 'bell.fill' : 'bell'} swiftStyle={{ width: 26, height: 26, foregroundStyle: locked ? '#888888' : dark ? '#e8a93a' : '#8f5e07' }} />
            <div className="col grow">
              <span className={locked ? 'pfMain muted' : 'pfMain'}>{nameOf(a.symbol, a.instrumentType)} {exactPx(a.price)}</span>
              <span className="muted">{a.reached ? 'Reached ' + new Date(a.reached.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : a.side === 'above' ? 'Waiting for a rise' : 'Waiting for a fall'}</span>
            </div>
          </button>
          <button type="button" className="iconBtn" aria-label={'Remove alert for ' + nameOf(a.symbol, a.instrumentType) + ' at ' + exactPx(a.price)} disabled={!!locked || !!removing} onClick={() => void remove(a.id)}>Remove</button>
        </div>
      ))}
    </>
  )
}

type Scroller = RefObject<ComponentRef<typeof UI.Scroll> | null>

export function Orders({ testID = 'orders', scroller, header }: { testID?: string; scroller?: Scroller; header?: ReactNode }) {
  const a = useStore(account)
  const c = useStore(conn)
  const gate = tradeGate(c)
  const warning = orderListNotice(c.status, a?.accountNumber)
  const live = useStore(accountLive)
  const stale = c.state !== 'ready' || !!warning || !live
  const [opened, setOpened] = useState<string>()
  const requested = useStore(orderToShow)
  const list = useRef<HTMLDivElement | null>(null)
  const focus = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    if (!requested || requested.account !== a?.accountNumber) return
    if (!a.orders.some((o) => o.id === requested.id)) {
      if (live) orderToShow.set(null)
      return
    }
    if (opened !== requested.id) {
      setOpened(requested.id)
      return
    }
    // The row may be inside a native swipe view. Scroll the list itself once
    // the expanded row has been measured, including any notices above it.
    let attempts = 0
    let frame = requestAnimationFrame(function reveal() {
      if (orderToShow.get() !== requested) return
      const row = focus.current?.getBoundingClientRect()
      const content = list.current?.getBoundingClientRect()
      if (!row?.height || !content?.height) {
        if (++attempts < 6) frame = requestAnimationFrame(reveal)
        else orderToShow.set(null)
        return
      }
      scroller?.current?.scrollTo({ x: 0, y: Math.max(0, row.top - content.top), animated: false })
      orderToShow.set(null)
    })
    return () => cancelAnimationFrame(frame)
  }, [a, live, opened, requested, scroller])
  const known = useStore(intents)
  const orders = a?.orders ?? []
  const { working, done } = useOrders()
  const { maybeReplacedText } = replacements({ orders, intents: known })
  const streams = working.map((o) => orderStream(o, a?.positions ?? NONE))
  useQuoteSubs(streams)
  const book = useQuoteBook()
  const toggle = (id: string) => {
    haptic.select()
    setOpened(opened === id ? undefined : id)
  }
  return (
    <div className="col" data-testid={testID} ref={list}>
      {header}
      <Unresolved />
      {warning ? <div className="banner bannerWarn">{warning}</div> : null}
      {gate.modifyReason && working.length && c.tradeKey === 'ready' && !c.status?.readOnly && c.state === 'ready' ? <div className="banner bannerWarn">{gate.modifyReason}</div> : null}
      {!working.length ? <iOS.ContentUnavailableView title="No working orders" systemImage="tray" actions={[]} style={{ height: 154 }} /> : null}
      {working.map((o, n) => {
        const price = priceOf(o, known)
        const open = opened === o.id
        const can = orderActions(o, gate.canModify)
        const stream = streams[n]
        const distance = !stale && stream && c.status?.marketData === 'connected' && book.fresh(stream) ? orderDistance(o, book.quote(stream)) : undefined
        const state = maybeReplacedText(o)
        const facts = value(rowWords(o, state))
        const type = o.orderType || 'Type unknown'
        const action = o.legs.length === 1 ? o.legs[0].action : undefined
        const effect = action?.endsWith(' to Close') ? 'To close' : action?.endsWith(' to Open') ? 'To open' : ''
        const terms = [type, effect.toLowerCase(), tifWords(o) === 'DAY' ? 'day' : tifWords(o), state || (o.status !== 'Live' || isUnconfirmed(o) ? orderStatusText(o) : '')].filter(Boolean).join(', ')
        const row = (
          <div ref={open ? focus : undefined} className={open ? 'pfBlock pfOpen' : 'pfBlock'} data-testid={'order-' + o.id}>
            <div className="row pfWrap" style={{ columnGap: 8 }}>
              <button type="button" className="row pfLabel" aria-expanded={open} aria-label={orderWords(o) + ', ' + facts + ', ' + price + (distance ? ', ' + distance.text : '')}
                data-testid={'open-' + o.id} onClick={() => toggle(o.id)}>
                <Ring progress={distance?.progress} />
                <div className="col grow" style={{ gap: 3 }}>
                  <span className={stale ? 'pfMain muted' : 'pfMain'}>{headline(o)}</span>
                  <span className="muted">{value(terms)}</span>
                </div>
              </button>
              <button type="button" className="col pfOrderPrice" disabled={!can.change} onClick={() => changePrice(o)} aria-label={priceName(o, price)} data-testid={'price-' + o.id}>
                <span className={stale ? 'pfMain muted' : 'pfMain'}>{value(price)}</span>
                <span className="muted">{distance?.text ?? '–'}</span>
              </button>
            </div>
            <LostState order={o} />
            <CancelState order={o} />
            {open ? (
              <div className="col pfMore">
                <OrderFacts order={o} working={working} />
                <span className="muted">{value([state ?? orderStatusText(o), doubtText(o)].filter(Boolean).join(', '))}</span>
                {gate.modifyReason ? <span className="muted">{c.tradeKey === 'setup' ? 'Turn on the trade key' : gate.modifyReason}</span> : null}
                <OrderActions order={o} />
              </div>
            ) : null}
          </div>
        )
        return can.change || can.cancel || can.bracket === 'on' ? (
          <UI.Swipeable.Root key={o.id}>
            {row}
            <UI.Swipeable.Actions edge="trailing" fullSwipe={false}>
              {can.cancel ? <UI.Swipeable.Action destructive onAction={() => cancelOrder(o)}>Cancel</UI.Swipeable.Action> : null}
              {can.change ? <UI.Swipeable.Action color="#8f5e07" onAction={() => changePrice(o)}>Change price</UI.Swipeable.Action> : null}
              {can.bracket === 'on' ? <UI.Swipeable.Action destructive onAction={() => cancelBracket(o)}>Cancel bracket</UI.Swipeable.Action> : null}
            </UI.Swipeable.Actions>
          </UI.Swipeable.Root>
        ) : <div key={o.id}>{row}</div>
      })}
      <PriceAlerts />
      <span className="pfSection">Filled and closed today</span>
      {!done.length ? <span className="muted" style={{ padding: '7px 18px' }}>Nothing yet</span> : null}
      {done.map((o) => {
        const replacement = replacementOf(o, { orders, intents: known })
        const description = legs(o)
        const status = '#' + o.id + ', ' + (o.orderType ? '' : 'Type unknown, ') + value(doneStatus(o, replacement?.text))
        const price = (replacement ? (filledNothing(o) ? 'Was ' : 'Fill ') : '') + value(donePrice(o, known))
        const open = opened === o.id
        return (
          <div key={o.id} ref={open ? focus : undefined} className={open ? 'pfBlock pfOpen' : 'pfBlock'} data-testid={'done-' + o.id}>
            <button type="button" className="row pfHistory pfWrap" data-testid={'done-row-' + o.id} aria-label={[description, status, price].join(', ')} aria-expanded={open} onClick={() => toggle(o.id)}>
              <div className="col" style={{ flex: '1 1 152px', gap: 3 }}>
                <span style={{ fontSize: pt(15), fontWeight: 500 }}>{description}</span>
                <span>{status}</span>
              </div>
              <span style={{ fontSize: pt(15) }}>{price}</span>
            </button>
            <LostState order={o} />
            <CancelState order={o} />
            {open ? <div className="col pfMore"><OrderFacts order={o} working={working} /></div> : null}
          </div>
        )
      })}
    </div>
  )
}

type Place = ReturnType<typeof portfolioPlace>

function List({ place, part, scroller, children }: { place: Place; part: PortfolioPart; scroller: Scroller; children: ReactNode }) {
  const request = useStore(orderToShow)
  const restoring = useRef(!request)
  const offset = useRef(place.place[part])
  // Once a notice has taken us to an order, don't jump back when its row resizes.
  useEffect(() => {
    if (request) restoring.current = false
  }, [request])
  useEffect(() => () => place.scroll(part, offset.current), [place, part])
  return (
    <UI.Scroll
      ref={scroller}
      style={{ flex: 1 }}
      onContentLayout={() => {
        if (!request && restoring.current && offset.current > 0) scroller.current?.scrollTo({ x: 0, y: offset.current, animated: false })
      }}
      onScroll={(e) => {
        if (e.userInitiated || e.phase === 'drag-start' || e.phase === 'scroll-to-top') restoring.current = false
        if (restoring.current) return
        offset.current = Math.max(0, Math.min(e.offset.y, e.content.height - e.viewport.height))
        if (e.phase === 'drag-end' || e.phase === 'momentum-end' || e.phase === 'scroll-to-top') place.scroll(part, offset.current)
      }}
    >
      {children}
    </UI.Scroll>
  )
}

export function AccountScreen(head: HeadProps) {
  const a = useStore(account)
  const c = useStore(conn)
  const id = portfolioKey(c.pairing?.serverId, c.status?.env, a?.accountNumber)
  return <Portfolio key={id} id={id} head={head} />
}

function Portfolio({ id, head }: { id?: string; head: HeadProps }) {
  const a = useStore(account)
  const [place] = useState(() => portfolioPlace(id))
  const [part, setPart] = useState(place.place.part)
  const ref = useRef<HTMLDivElement | null>(null)
  const scroller = useRef<ComponentRef<typeof UI.Scroll>>(null)
  const { w, h } = useSize(ref)
  const scale = useTextScale()
  const loading = !a || a.loaded === false && !a.balances && !a.positions.length && !a.orders.length
  const positions = usePositions()
  useQuoteSubs(positions.map(({ p }) => p.streamerSymbol))
  const choice = useStore(portfolioToShow)
  const requested = useStore(orderToShow)
  const sending = useStore(ticketPhase, (p) => p.kind === 'sending')
  useEffect(() => {
    if (!requested || !a || sending) return
    if (requested.account !== a.accountNumber) {
      if (a.accounts.some((x) => x.accountNumber === requested.account)) selectAccount(requested.account)
      else orderToShow.set(null)
      return
    }
    if (part !== 'orders') {
      place.select('orders')
      setPart('orders')
    }
  }, [a, requested, part, place, sending])
  useEffect(() => {
    if (!id || !choice) return
    portfolioToShow.set(null)
    if (!requested) {
      place.select(choice)
      setPart(choice)
    }
  }, [id, choice, place, requested])
  const header = (
    <>
      <AccountHead positions={positions} loading={loading} {...head} />
      <div style={{ padding: '2px 14px 6px', flex: 'none' }}>
        <iOS.Picker
          label="Portfolio" selection={part} testID="portfolio-switch" style={{ height: 44 }}
          swiftStyle={{ pickerStyle: 'segmented' }}
          onSelectionChange={(next) => {
            if (next !== 'positions' && next !== 'orders') return
            haptic.select()
            orderToShow.set(null)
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
      <List key={part} part={part} place={place} scroller={scroller}>
        {small && (loading || part === 'positions') ? header : null}
        {loading ? [0, 1, 2].map((n) => <div key={n} className="pfPosition" style={{ padding: 18 }}><div className="pfPlaceholder" style={{ height: pt(20), width: '52%' }} /><div className="pfPlaceholder" style={{ height: pt(14) }} /></div>) :
          part === 'positions' ? <Positions positions={positions} width={w / scale} /> : <Orders scroller={scroller} header={small ? header : null} />}
      </List>
    </div>
  )
}

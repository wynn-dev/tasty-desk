// Account line, positions (grouped by underlying, P/L day/open, greeks) and
// orders (alarms and unresolved actions first, working with swipe-to-cancel and
// change-price, then filled today).
import { nameOf } from '@tasty-desk/core/symbols'
import { filledNothing, isUnconfirmed, orderStatus } from '@tasty-desk/core/orderStatus'
import { orderListNotice } from '@tasty-desk/core/orderWords'
import { replacements } from '@tasty-desk/core/replaced'
import type { Instrument, Order, Position } from '@tasty-desk/core/types'
import * as UI from 'one/ui'
import { useRef, useState, type ReactNode } from 'react'
import { brackets, lostOf } from '../lib/brackets'
import { call, conn } from '../lib/conn'
import { account, accountLive, instrumentOf } from '../lib/data'
import { compact, dir, money, pnl, px } from '../lib/format'
import { tradeGate } from '../lib/gate'
import { haptic } from '../lib/haptics'
import { alarms, cancelOf, intents, isOpen, replacementOf, unanswered } from '../lib/intents'
import { tail } from '../lib/orderFlow'
import { openCancel, openChange } from '../lib/orderSheet'
import { sent, sentTo } from '../lib/sent'
import { openContract } from '../lib/openContract'
import { bracketMates, selectAccount } from '../lib/orders'
import { doneStatus, donePrice, orderActions, priceName, priceOf } from '../lib/orderRows'
import { groupPositions, headingOf, totals, viewOf } from '../lib/pnl'
import { useQuoteBook } from '../lib/quotes'
import { daySlot, moneySlot } from '../lib/slots'
import { selectSymbol } from '../lib/state'
import { useStore } from '../lib/store'
import { useQuoteSubs } from '../lib/subs'
import { bracketWords, orderWords, plainWords, rowWords } from '../lib/ticket'
import { pt, useTextScale } from '../lib/textScale'
import { useOrders } from '../lib/useOrders'
import { Empty, KV } from './bits'
import { IntentNotice, UnansweredNotice } from './IntentNotice'
import { IntentOutcome } from './IntentView'
import { useSize } from './size'

const NONE: Position[] = []
function usePositions(ms: number) {
  const positions = useStore(account, (a) => a?.positions ?? NONE)
  const live = useStore(accountLive)
  const streaming = useStore(conn, (c) => c.state === 'ready' && c.status?.marketData === 'connected')
  useQuoteSubs(positions.map((p) => p.streamerSymbol))
  const book = useQuoteBook(ms)
  return positions.map((p) => {
    const s = p.streamerSymbol
    return viewOf(p, book.quote(s), live && streaming && !!s && book.fresh(s))
  })
}

/** Net liq, day P/L and buying power, as many as the line takes. Day P/L is summed from live marks. */
export function AccountLine() {
  const a = useStore(account)
  const live = useStore(accountLive)
  const { day, stale: old } = totals(usePositions(500), a?.closedToday)
  const stale = old || (day !== undefined && !live)
  const b = a?.balances
  const balanceClass = live ? '' : 'stale'
  return (
    <div className="drop" style={{ flex: '1 1 0', columnGap: 16 }} data-testid="account-line">
      <KV k="Net liq" v={moneySlot(b?.netLiq)} cls={balanceClass} testID="net-liq" />
      <KV k="Day P/L" v={daySlot(day, b?.netLiq)} cls={stale ? 'stale' : dir(day, 0)} testID={stale ? 'day-pl-stale' : 'day-pl'} />
      <KV k="Option BP" v={moneySlot(b?.derivativeBp)} cls={balanceClass} />
      <KV k="Stock BP" v={moneySlot(b?.equityBp)} cls={balanceClass} />
      {a?.accountNumber ? <KV k="Account" v={tail(a.accountNumber)} /> : null}
    </div>
  )
}

/** Points at 100% text a table with every column takes; below it each position takes two lines. */
const COLUMNS = 430
const COL = { mark: 64, day: 74, open: 78, delta: 48 }

export function Positions({ testID = 'positions' }: { testID?: string }) {
  const positions = usePositions(250)
  const box = useRef<HTMLDivElement | null>(null)
  const { w } = useSize(box)
  const text = useTextScale()
  const groups = groupPositions(positions)
  const table = w >= COLUMNS * text
  const Row = table ? TableRow : TwoLines
  return (
    <div ref={box} className="col scroll grow" data-testid={testID}>
      {!positions.length ? (
        <Empty>No open positions.</Empty>
      ) : (
        <>
          <div className="thead">
            <span className="th" style={{ flex: 1, textAlign: 'left' }}>
              Position
            </span>
            {table ? (
              <>
                <span className="th" style={{ width: pos(COL.mark, text) }}>Mark</span>
                <span className="th" style={{ width: pos(COL.day, text) }}>Day</span>
                <span className="th" style={{ width: pos(COL.open, text) }}>Open</span>
                <span className="th" style={{ width: pos(COL.delta, text) }}>Δ</span>
              </>
            ) : (
              <span className="th">Open, day P/L</span>
            )}
          </div>
          {w > 0
            ? groups.map((g) => (
                <div key={g.underlying}>
                  <Row
                    group
                    text={text}
                    name={g.underlying}
                    stale={g.stale}
                    day={g.day}
                    open={g.open}
                    delta={g.delta}
                    testID={`held-${g.underlying}`}
                    onPress={opening(headingOf(g))}
                  />
                  {g.rows.map((v, n) => (
                    <Row
                      key={v.p.key}
                      testID={`held-${g.underlying}-${n}`}
                      text={text}
                      name={`${v.p.quantity > 0 ? '+' : ''}${signedQty(v.p.quantity)} ${nameOf(v.p.symbol, v.p.instrumentType)}`}
                      old={v.p.stale}
                      short={v.p.quantity < 0}
                      average={v.p.averageOpenPrice}
                      stale={v.stale}
                      mark={v.mark}
                      day={v.day}
                      open={v.open}
                      delta={v.delta}
                      theta={v.theta}
                      onPress={() => openPosition(v.p)}
                    />
                  ))}
                </div>
              ))
            : null}
        </>
      )}
    </div>
  )
}

const opening = (own?: Instrument) => own && (() => selectSymbol(own))

/** An option opens its underlying's chain at that contract; anything else is followed itself. */
function openPosition(p: Position) {
  if (openContract(p, (input) => call('symbols.resolve', { input }))) haptic.select()
  else if (p.streamerSymbol) selectSymbol(instrumentOf({ symbol: p.symbol, instrumentType: p.instrumentType, streamerSymbol: p.streamerSymbol }))
}

const signedQty = (n: number) => String(n).replace('-', '−')
const pos = (width: number, text: number) => Math.round(width * text)

interface RowProps {
  name: string
  /** the underlying's own line, with its totals */
  group?: boolean
  stale: boolean
  /** the position itself is not current, whatever its price is */
  old?: boolean
  short?: boolean
  average?: number
  mark?: number
  day?: number
  open?: number
  delta?: number
  theta?: number
  text: number
  testID?: string
  /** none: only a heading */
  onPress?: () => void
}

function RowBox({ group, testID, onPress, gap, children }: Pick<RowProps, 'group' | 'testID' | 'onPress'> & { gap?: number; children: ReactNode }) {
  const className = group ? 'tr posRow posGroup' : 'tr posRow'
  if (!onPress)
    return (
      <div className={className} style={{ gap }} data-testid={testID}>
        {children}
      </div>
    )
  return (
    <button type="button" className={className} style={{ gap }} data-testid={testID} onClick={onPress}>
      {children}
    </button>
  )
}

function TableRow({ name, group, old, short, average, mark, stale, day, open, delta, theta, text, testID, onPress }: RowProps) {
  const weight = group ? 700 : 500
  return (
    <RowBox group={group} testID={testID} onPress={onPress}>
      <span className="col" style={{ flex: 1, gap: 1 }}>
        <span className={group ? 'sym' : old ? 'posName stale' : short ? 'posName down' : 'posName'}>{name}</span>
        {!group ? (
          <span className={stale ? 'posLine stale' : 'posLine faint'}>
            avg {px(average)}
            {theta !== undefined ? ` · θ ${plain(theta)}` : ''}
          </span>
        ) : null}
      </span>
      <span className={stale ? 'c stale' : 'c'} style={{ width: pos(COL.mark, text) }}>{group ? '' : px(mark)}</span>
      <span className={`c ${stale ? 'stale' : dir(day, 0)}`} style={{ width: pos(COL.day, text), fontWeight: weight }}>{pnl(day, 0)}</span>
      <span className={`c ${stale ? 'stale' : dir(open, 0)}`} style={{ width: pos(COL.open, text), fontWeight: weight }}>{pnl(open, 0)}</span>
      <span className={stale ? 'c stale' : 'c muted'} style={{ width: pos(COL.delta, text) }}>{plain(delta)}</span>
    </RowBox>
  )
}

/** For a narrow pane or large text: the name over the marks, open P/L over the day's. θ goes first, then Δ, then the average. */
function TwoLines({ name, group, old, short, average, mark, stale, day, open, delta, theta, testID, onPress }: RowProps) {
  return (
    <RowBox group={group} testID={testID} onPress={onPress} gap={10}>
      <span className="col" style={{ flex: 1, gap: 2 }}>
        <span className={group ? 'sym' : old ? 'posName stale' : short ? 'posName down' : 'posName'}>{name}</span>
        <span className={stale ? 'drop posLine stale' : 'drop posLine muted'} style={{ columnGap: 8 }}>
          {!group ? <span>{px(mark)}</span> : null}
          {!group ? <span className="faint">avg {px(average)}</span> : null}
          <span className={stale ? 'stale' : 'faint'}>Δ {plain(delta)}</span>
          {theta !== undefined ? <span className={stale ? 'stale' : 'faint'}>θ {plain(theta)}</span> : null}
        </span>
      </span>
      <span className="col" style={{ flex: 'none', alignItems: 'flex-end', gap: 2 }}>
        <span className={stale ? 'stale' : dir(open, 0)} style={{ fontWeight: group ? 700 : 600, fontSize: pt(13) }}>{pnl(open, 0)}</span>
        <span className={`posLine ${stale ? 'stale' : dir(day, 0)}`}>{pnl(day, 0)}</span>
      </span>
    </RowBox>
  )
}

/** A greek as a whole number, never "-0". */
const plain = (v: number | undefined) => (v === undefined ? '—' : String(Math.round(v) || 0).replace('-', '−'))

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
    <div className="col scroll grow" data-testid={testID}>
      {warning ? <div className="banner bannerWarn">{warning}</div> : null}
      <Unresolved />
      {!gate.canModify && gate.reason && working.length ? <div className="banner bannerWarn">{gate.reason}</div> : null}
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
            <button type="button" className="chip" style={{ margin: '6px 0', whiteSpace: 'normal', maxWidth: '100%' }} disabled={!can.change} onClick={() => openChange(o)} aria-label={priceName(o, price)} data-testid={`price-${o.id}`}>
              {price}
            </button>
            {open ? (
              <div className="row" style={{ flex: '1 0 100%', gap: 8, flexWrap: 'wrap', paddingBottom: 10 }}>
                <button type="button" className="btn" style={ACTION} disabled={!can.change} onClick={() => openChange(o)} data-testid={`change-${o.id}`}>
                  Change price
                </button>
                <button type="button" className="btn btnDanger" style={ACTION} disabled={!can.cancel} onClick={() => openCancel({ accountNumber: o.accountNumber, orderId: o.id })} data-testid={`cancel-order-${o.id}`}>
                  Cancel order
                </button>
                {can.bracket ? (
                  <button type="button" className="btn btnDanger" style={ACTION} disabled={can.bracket === 'off'} onClick={() => openCancel({ accountNumber: o.accountNumber, complexOrderId: o.complexOrderId })} data-testid={`cancel-bracket-${o.id}`}>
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
                <UI.Swipeable.Action destructive onAction={() => openCancel({ accountNumber: o.accountNumber, complexOrderId: o.complexOrderId })}>
                  Cancel bracket
                </UI.Swipeable.Action>
              ) : null}
              {o.cancellable ? (
                <UI.Swipeable.Action destructive onAction={() => openCancel({ accountNumber: o.accountNumber, orderId: o.id })}>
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

/** Which account the app shows and trades. Only for logins with more than one. */
export function AccountPicker() {
  const a = useStore(account)
  const all = a?.accounts ?? []
  if (all.length < 2) return null
  return (
    <div className="row picker" role="radiogroup" aria-label="Account" data-testid="account-picker">
      {all.map((x) => {
        const on = x.accountNumber === a?.accountNumber
        return (
          <button key={x.accountNumber} type="button" role="radio" aria-checked={on} className={on ? 'chip chipOn' : 'chip'} data-testid={`account-${tail(x.accountNumber)}`} onClick={() => selectAccount(x.accountNumber)}>
            {x.nickname || 'Account'} {tail(x.accountNumber)}
          </button>
        )
      })}
    </div>
  )
}

export function AccountScreen() {
  const [tab, setTab] = useState<'positions' | 'orders'>('positions')
  const a = useStore(account)
  const working = useOrders().working.length
  const deviceId = useStore(conn, (c) => c.device?.id)
  const open = useStore(intents, (l) => l.some((i) => isOpen(i, deviceId)))
  const unresolved = useUnanswered().length > 0 || open
  return (
    <div className="panel grow">
      <AccountPicker />
      <div className="paneHead">
        <button type="button" role="tab" aria-selected={tab === 'positions'} className={tab === 'positions' ? 'chip chipOn' : 'chip'} data-testid="tab-positions" onClick={() => setTab('positions')}>
          POSITIONS · {a?.positions.length ?? 0}
        </button>
        <button type="button" role="tab" aria-selected={tab === 'orders'} className={tab === 'orders' ? 'chip chipOn' : 'chip'} onClick={() => setTab('orders')} data-testid="tab-orders">
          ORDERS · {working}
          {unresolved ? ' !' : ''}
        </button>
        <span className="grow" />
        <span className="faint" style={{ fontSize: pt(11) }}>
          {a?.balances ? `cash ${compact(a.balances.cash)}` : ''}
        </span>
      </div>
      {tab === 'positions' ? <Positions /> : <Orders />}
    </div>
  )
}

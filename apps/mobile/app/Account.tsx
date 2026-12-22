// Account line, positions (grouped by underlying, P/L day/open, greeks) and
// orders (alarms and unresolved actions first, working with swipe-to-cancel and
// change-price, then filled today).
import { optionLabel } from '@tasty-desk/core/symbols'
import type { Order, OrderIntent, Position } from '@tasty-desk/core/types'
import * as UI from 'one/ui'
import { useRef, useState } from 'react'
import { conn } from '../lib/conn'
import { account, instrumentOf } from '../lib/data'
import { compact, dir, money, pnl, px } from '../lib/format'
import { tradeGate } from '../lib/gate'
import { haptic } from '../lib/haptics'
import { alarms, cancelOf, intents, isOpen, outcomeOf } from '../lib/intents'
import { tail } from '../lib/orderFlow'
import { acknowledge, bracketMates, cancelOrder, isWorking, recheck, selectAccount } from '../lib/orders'
import { doneStatus, donePrice, doneWords, priceName, priceOf } from '../lib/orderRows'
import { groupPositions, viewOf } from '../lib/pnl'
import { getQuote, useQuoteClock } from '../lib/quotes'
import { selectSymbol } from '../lib/state'
import { useStore } from '../lib/store'
import { useQuoteSubs } from '../lib/subs'
import { orderPrice, orderWords, tifWords, workingWords } from '../lib/ticket'
import { pt, useTextScale } from '../lib/textScale'
import { Empty, KV } from './bits'
import { ChangePrice } from './ChangePrice'
import { IntentOutcome } from './IntentView'
import { useSize } from './size'

const NONE: Position[] = []
const usePositions = () => useStore(account, (a) => a?.positions ?? NONE)

/** Net liq, day P/L and buying power, as many as the line takes. Day P/L is summed from live marks. */
export function AccountLine() {
  const a = useStore(account)
  const positions = usePositions()
  useQuoteSubs(positions.map((p) => p.streamerSymbol))
  useQuoteClock(500)
  const day = positions.reduce((n, p) => n + (viewOf(p, getQuote(p.streamerSymbol)).day ?? 0), 0)
  const b = a?.balances
  return (
    <div className="drop" style={{ flex: '1 1 0', columnGap: 18 }} data-testid="account-line">
      <KV k="Net liq" v={money(b?.netLiq, 0)} testID="net-liq" />
      <KV k="Day P/L" v={positions.length ? pnl(day, 0) : '—'} cls={dir(day, 0)} testID="day-pl" />
      <KV k="Option BP" v={money(b?.derivativeBp, 0)} />
      <KV k="Stock BP" v={money(b?.equityBp, 0)} />
      {a?.accountNumber ? <KV k="Account" v={tail(a.accountNumber)} /> : null}
    </div>
  )
}

/** Points at 100% text a table with every column takes; below it each position takes two lines. */
const COLUMNS = 430
const COL = { mark: 64, day: 74, open: 78, delta: 48 }

export function Positions({ testID = 'positions' }: { testID?: string }) {
  const positions = usePositions()
  const box = useRef<HTMLDivElement | null>(null)
  const { w } = useSize(box)
  const text = useTextScale()
  useQuoteSubs(positions.map((p) => p.streamerSymbol))
  useQuoteClock()
  const groups = groupPositions(positions.map((p) => viewOf(p, getQuote(p.streamerSymbol))))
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
                    day={g.day}
                    open={g.open}
                    delta={g.delta}
                    onPress={() => selectSymbol({ symbol: g.underlying, instrumentType: g.underlying.startsWith('/') ? 'Future' : 'Equity', streamerSymbol: g.underlying })}
                  />
                  {g.rows.map((v) => (
                    <Row
                      key={v.p.key}
                      text={text}
                      name={`${v.p.quantity > 0 ? '+' : ''}${signedQty(v.p.quantity)} ${v.p.instrumentType.includes('Option') ? optionLabel(v.p.symbol) : v.p.symbol}`}
                      short={v.p.quantity < 0}
                      average={v.p.averageOpenPrice}
                      mark={v.mark}
                      day={v.day}
                      open={v.open}
                      delta={v.delta}
                      theta={v.theta}
                      onPress={() => v.p.streamerSymbol && selectSymbol(instrumentOf({ symbol: v.p.symbol, instrumentType: v.p.instrumentType, streamerSymbol: v.p.streamerSymbol }))}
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

const signedQty = (n: number) => String(n).replace('-', '−')
const pos = (width: number, text: number) => Math.round(width * text)

interface RowProps {
  name: string
  /** the underlying's own line, with its totals */
  group?: boolean
  short?: boolean
  average?: number
  mark?: number
  day?: number
  open?: number
  delta?: number
  theta?: number
  text: number
  onPress: () => void
}

function TableRow({ name, group, short, average, mark, day, open, delta, theta, text, onPress }: RowProps) {
  const weight = group ? 700 : 500
  return (
    <button type="button" className={group ? 'tr posRow posGroup' : 'tr posRow'} onClick={onPress}>
      <span className="col" style={{ flex: 1, gap: 1 }}>
        <span className={group ? 'sym' : short ? 'posName down' : 'posName'}>{name}</span>
        {!group ? (
          <span className="posLine faint">
            avg {px(average)}
            {theta !== undefined ? ` · θ ${plain(theta)}` : ''}
          </span>
        ) : null}
      </span>
      <span className="c" style={{ width: pos(COL.mark, text) }}>{group ? '' : px(mark)}</span>
      <span className={`c ${dir(day, 0)}`} style={{ width: pos(COL.day, text), fontWeight: weight }}>{pnl(day, 0)}</span>
      <span className={`c ${dir(open, 0)}`} style={{ width: pos(COL.open, text), fontWeight: weight }}>{pnl(open, 0)}</span>
      <span className="c muted" style={{ width: pos(COL.delta, text) }}>{plain(delta)}</span>
    </button>
  )
}

/** For a narrow pane or large text: the name over the marks, open P/L over the day's. θ goes first, then Δ, then the average. */
function TwoLines({ name, group, short, average, mark, day, open, delta, theta, onPress }: RowProps) {
  return (
    <button type="button" className={group ? 'tr posRow posGroup' : 'tr posRow'} style={{ gap: 10 }} onClick={onPress}>
      <span className="col" style={{ flex: 1, gap: 2 }}>
        <span className={group ? 'sym' : short ? 'posName down' : 'posName'}>{name}</span>
        <span className="drop posLine muted" style={{ columnGap: 8 }}>
          {!group ? <span>{px(mark)}</span> : null}
          {!group ? <span className="faint">avg {px(average)}</span> : null}
          <span className="faint">Δ {plain(delta)}</span>
          {theta !== undefined ? <span className="faint">θ {plain(theta)}</span> : null}
        </span>
      </span>
      <span className="col" style={{ flex: 'none', alignItems: 'flex-end', gap: 2 }}>
        <span className={dir(open, 0)} style={{ fontWeight: group ? 700 : 600, fontSize: pt(13) }}>{pnl(open, 0)}</span>
        <span className={`posLine ${dir(day, 0)}`}>{pnl(day, 0)}</span>
      </span>
    </button>
  )
}

/** A greek as a whole number, never "-0". */
const plain = (v: number | undefined) => (v === undefined ? '—' : String(Math.round(v) || 0).replace('-', '−'))

/** Order actions being sent or with an unknown outcome, and server alarms. Nothing here resends. */
function Unresolved() {
  const list = useStore(intents)
  const alarmList = useStore(alarms)
  const deviceId = useStore(conn, (c) => c.device?.id)
  const accountNumber = useStore(account, (a) => a?.accountNumber)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const open = list.filter((i) => isOpen(i, deviceId))
  const act = async (i: OrderIntent, fn: (i: OrderIntent) => Promise<void>) => {
    setBusy(i.id)
    setError(null)
    try {
      await fn(i)
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(null)
    }
  }
  return (
    <>
      {alarmList.map((a) => (
        <div key={`${a.time}:${a.message}`} className={`banner ${a.level === 'critical' ? 'bannerErr' : 'bannerWarn'}`} data-testid="alarm">
          <span className="grow">
            {a.accountNumber ? `${tail(a.accountNumber)} · ` : ''}
            {a.message}
          </span>
          <button type="button" className="iconBtn" aria-label="Dismiss" onClick={() => alarms.set((l) => l.filter((x) => x !== a))}>
            ✕
          </button>
        </div>
      ))}
      {open.map((i) => (
        <div key={i.id} className="section" style={{ gap: 6 }} data-testid={`intent-${i.id}`}>
          <span className="lbl accent">
            {i.operation === 'cancel' ? 'Cancel' : i.operation === 'replace' ? 'Price change' : 'Order'}
            {i.accountNumber !== accountNumber ? ` · account ${tail(i.accountNumber)}` : ''}
          </span>
          <span className="mono" style={{ fontSize: pt(12) }}>
            {i.summary.join(' · ')}
          </span>
          <IntentOutcome intent={i} />
          {i.outcome === 'unknown' ? (
            <div className="row" style={{ gap: 8 }}>
              <button type="button" className="btn btnSm" disabled={busy === i.id} onClick={() => void act(i, recheck)}>
                Check now
              </button>
              <button type="button" className="btn btnSm" disabled={busy === i.id} onClick={() => void act(i, acknowledge)}>
                Hide on this iPhone
              </button>
            </div>
          ) : null}
        </div>
      ))}
      {error ? <div className="banner bannerErr">{error}</div> : null}
    </>
  )
}

/** The latest cancel of an order, followed until the order is done. */
function CancelState({ order }: { order: Order }) {
  const i = useStore(intents, (l) => cancelOf(l, order))
  return i ? <IntentOutcome intent={i} testID={`cancel-${order.id}`} /> : null
}

export function Orders({ testID = 'orders' }: { testID?: string }) {
  const a = useStore(account)
  const c = useStore(conn)
  const gate = tradeGate(c)
  const [edit, setEdit] = useState<Order | null>(null)
  const [error, setError] = useState<string | null>(null)
  const orders = a?.orders ?? []
  const working = orders.filter(isWorking)
  const done = orders.filter((o) => !isWorking(o)).slice(0, 50)
  async function cancel(o: Order, bracket: boolean) {
    setError(null)
    try {
      const i = await cancelOrder(o, bracket)
      // the row follows the cancel from here; a refusal is final and says why
      const r = outcomeOf(i)
      if (r.tone === 'bad') throw new Error(`#${o.id} ${r.text}`)
      haptic.success()
    } catch (e) {
      haptic.error()
      setError((e as Error).message)
    }
  }
  return (
    <div className="col scroll grow" data-testid={testID}>
      <Unresolved />
      {error ? (
        <div className="banner bannerErr" data-testid="orders-error">
          {error}
        </div>
      ) : null}
      {!gate.canModify && gate.reason && working.length ? <div className="banner bannerWarn">{gate.reason}</div> : null}
      <span className="lbl" style={{ padding: '10px 12px 4px' }}>
        Working · {working.length}
      </span>
      {!working.length ? <Empty>No working orders.</Empty> : null}
      {working.map((o) => {
        const mates = bracketMates(o, orders)
        const price = priceOf(o)
        const row = (
          <div className="tr" style={{ minHeight: 48, gap: 10, flexWrap: 'wrap', justifyContent: 'flex-end' }} data-testid={`order-${o.id}`}>
            <div className="col" style={{ flex: `1 1 ${pt(170)}`, gap: 1, paddingTop: 6, paddingBottom: 6 }}>
              <span style={{ fontSize: pt(12.5), fontWeight: 600 }}>{orderWords(o)}</span>
              <span className="faint" style={{ fontSize: pt(10.5) }}>
                {o.orderType.toUpperCase()} · {tifWords(o)} · {o.status}
                {o.complexOrderTag ? ` · ${o.complexOrderTag}` : ''}
              </span>
              {mates.length ? (
                <span className="faint" style={{ fontSize: pt(10.5) }}>
                  Bracket with {mates.map(workingWords).join(' / ')}
                </span>
              ) : null}
              <CancelState order={o} />
            </div>
            <button type="button" className="chip" disabled={!gate.canModify || !o.editable || orderPrice(o) === undefined} onClick={() => setEdit(o)} aria-label={priceName(o)} data-testid={`price-${o.id}`}>
              {price}
            </button>
          </div>
        )
        return gate.canModify && (o.cancellable || o.complexOrderId) ? (
          <UI.Swipeable.Root key={o.id}>
            {row}
            <UI.Swipeable.Actions edge="trailing">
              {o.complexOrderId ? (
                <UI.Swipeable.Action destructive onAction={() => void cancel(o, true)}>
                  Cancel bracket
                </UI.Swipeable.Action>
              ) : null}
              {o.cancellable ? (
                <UI.Swipeable.Action destructive onAction={() => void cancel(o, false)}>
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
      {done.map((o) => (
        <div key={o.id} className="tr" style={{ minHeight: 42, gap: 10 }} data-testid={`done-${o.id}`}>
          <div className="col" style={{ flex: 1, gap: 1, paddingTop: 5, paddingBottom: 5 }}>
            <span style={{ fontSize: pt(12.5) }}>{doneWords(o)}</span>
            <span className="faint" style={{ fontSize: pt(10.5) }}>
              {doneStatus(o)}
              {o.rejectReason ? ` · ${o.rejectReason}` : ''}
            </span>
            <CancelState order={o} />
          </div>
          <span className={o.status === 'Filled' ? 'strong' : 'muted'} style={{ flex: 'none', fontSize: pt(12) }}>
            {donePrice(o)}
          </span>
        </div>
      ))}
      <ChangePrice order={edit} onDone={() => setEdit(null)} />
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
  const working = (a?.orders ?? []).filter(isWorking).length
  const deviceId = useStore(conn, (c) => c.device?.id)
  const unresolved = useStore(intents, (l) => l.some((i) => isOpen(i, deviceId)))
  return (
    <div className="panel grow">
      <AccountPicker />
      <div className="paneHead" role="tablist">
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

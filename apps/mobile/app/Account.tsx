// Account line, positions (grouped by underlying, P/L day/open, greeks) and
// orders (alarms and unresolved actions first, working with swipe-to-cancel and
// change-price, then filled today).
import { optionLabel } from '@tasty-desk/core/symbols'
import type { Order, OrderIntent, Position } from '@tasty-desk/core/types'
import * as UI from 'one/ui'
import { useEffect, useState } from 'react'
import { conn } from '../lib/conn'
import { account, instrumentOf } from '../lib/data'
import { compact, dir, exactPx, money, pnl, px } from '../lib/format'
import { tradeGate } from '../lib/gate'
import { haptic } from '../lib/haptics'
import { alarms, cancelOf, intents, isOpen, outcomeOf } from '../lib/intents'
import { tail } from '../lib/orderFlow'
import { acknowledge, cancelOrder, isWorking, recheck, selectAccount } from '../lib/orders'
import { groupPositions, viewOf } from '../lib/pnl'
import { getQuote, quoteTick } from '../lib/quotes'
import { selectSymbol } from '../lib/state'
import { useStore } from '../lib/store'
import { useQuoteSubs } from '../lib/subs'
import { orderPrice, orderWords } from '../lib/ticket'
import { Empty, KV } from './bits'
import { ChangePrice } from './ChangePrice'
import { IntentOutcome } from './IntentView'

/** Re-render on quote frames, at most ~4 times a second (totals, not cells). */
function useQuoteClock(ms = 250) {
  const [, set] = useState(0)
  useEffect(() => {
    let last = 0
    let t: ReturnType<typeof setTimeout> | null = null
    const off = quoteTick.subscribe(() => {
      const now = Date.now()
      if (now - last >= ms) {
        last = now
        set((n) => (n + 1) % 1e6)
      } else if (!t)
        t = setTimeout(() => {
          t = null
          last = Date.now()
          set((n) => (n + 1) % 1e6)
        }, ms)
    })
    return () => {
      off()
      if (t) clearTimeout(t)
    }
  }, [ms])
}

const NONE: Position[] = []
const usePositions = () => useStore(account, (a) => a?.positions ?? NONE)

/** NET LIQ · DAY P/L · BP. Day P/L is summed from live marks. */
export function AccountLine({ compactLine }: { compactLine?: boolean }) {
  const a = useStore(account)
  const positions = usePositions()
  useQuoteSubs(positions.map((p) => p.streamerSymbol))
  useQuoteClock(500)
  const day = positions.reduce((n, p) => n + (viewOf(p, getQuote(p.streamerSymbol)).day ?? 0), 0)
  const b = a?.balances
  return (
    <div className="row" style={{ gap: compactLine ? 14 : 22 }} data-testid="account-line">
      <KV k="Net liq" v={money(b?.netLiq, 0)} testID="net-liq" />
      <KV k="Day P/L" v={positions.length ? pnl(day, 0) : '—'} cls={dir(day)} />
      <KV k={compactLine ? 'BP' : 'Option BP'} v={money(b?.derivativeBp, 0)} />
      {!compactLine ? <KV k="Stock BP" v={money(b?.equityBp, 0)} /> : null}
      {a?.accountNumber && !compactLine ? <KV k="Account" v={tail(a.accountNumber)} /> : null}
    </div>
  )
}

export function Positions({ testID = 'positions' }: { testID?: string }) {
  const positions = usePositions()
  useQuoteSubs(positions.map((p) => p.streamerSymbol))
  useQuoteClock()
  const groups = groupPositions(positions.map((p) => viewOf(p, getQuote(p.streamerSymbol))))
  if (!positions.length) return <Empty>No open positions.</Empty>
  return (
    <div className="col scroll grow" data-testid={testID}>
      <div className="thead">
        <span className="th" style={{ flex: 1, textAlign: 'left' }}>
          Position
        </span>
        <span className="th" style={{ width: 60 }}>
          Mark
        </span>
        <span className="th" style={{ width: 74 }}>
          Day
        </span>
        <span className="th" style={{ width: 78 }}>
          Open
        </span>
        <span className="th" style={{ width: 52 }}>
          Δ
        </span>
      </div>
      {groups.map((g) => (
        <div key={g.underlying}>
          <button
            type="button"
            className="tr"
            style={{ height: 34, width: '100%', border: 0, borderBottom: '1px solid var(--line)', backgroundColor: 'var(--panel-2)' }}
            onClick={() => selectSymbol({ symbol: g.underlying, instrumentType: g.underlying.startsWith('/') ? 'Future' : 'Equity', streamerSymbol: g.underlying })}
          >
            <span className="sym" style={{ flex: 1 }}>
              {g.underlying}
            </span>
            <span className="c" style={{ width: 60 }} />
            <span className={`c ${dir(g.day)}`} style={{ width: 74, fontWeight: 700 }}>
              {pnl(g.day, 0)}
            </span>
            <span className={`c ${dir(g.open)}`} style={{ width: 78, fontWeight: 700 }}>
              {pnl(g.open, 0)}
            </span>
            <span className="c muted" style={{ width: 52 }}>
              {g.delta.toFixed(0)}
            </span>
          </button>
          {g.rows.map((v) => (
            <div key={v.p.key} className="tr" style={{ height: 40 }} onClick={() => v.p.streamerSymbol && selectSymbol(instrumentOf({ symbol: v.p.symbol, instrumentType: v.p.instrumentType, streamerSymbol: v.p.streamerSymbol }))}>
              <div className="col" style={{ flex: 1 }}>
                <span style={{ fontSize: 12.5, fontWeight: 600 }} className={v.p.quantity > 0 ? '' : 'down'}>
                  {v.p.quantity > 0 ? '+' : ''}
                  {v.p.quantity} {v.p.instrumentType.includes('Option') ? optionLabel(v.p.symbol) : v.p.symbol}
                </span>
                <span className="faint" style={{ fontSize: 10.5 }}>
                  avg {px(v.p.averageOpenPrice)}
                  {v.theta !== undefined ? ` · θ ${v.theta.toFixed(0)}` : ''}
                </span>
              </div>
              <span className="c" style={{ width: 60 }}>
                {px(v.mark)}
              </span>
              <span className={`c ${dir(v.day)}`} style={{ width: 74 }}>
                {pnl(v.day, 0)}
              </span>
              <span className={`c ${dir(v.open)}`} style={{ width: 78 }}>
                {pnl(v.open, 0)}
              </span>
              <span className="c muted" style={{ width: 52 }}>
                {v.delta !== undefined ? v.delta.toFixed(0) : '—'}
              </span>
            </div>
          ))}
        </div>
      ))}
    </div>
  )
}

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
          <span className="mono" style={{ fontSize: 12 }}>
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
        const row = (
          <div className="tr" style={{ minHeight: 48, gap: 8 }} data-testid={`order-${o.id}`}>
            <div className="col" style={{ flex: 1, paddingTop: 6, paddingBottom: 6 }}>
              <span style={{ fontSize: 12.5, fontWeight: 600 }}>{orderWords(o)}</span>
              <span className="faint" style={{ fontSize: 10.5 }}>
                {o.orderType.toUpperCase()} · {String(o.timeInForce).toUpperCase()} · {o.status}
                {o.complexOrderTag ? ` · ${o.complexOrderTag}` : ''}
              </span>
              <CancelState order={o} />
            </div>
            <button type="button" className="chip" disabled={!gate.canModify || !o.editable || orderPrice(o) === undefined} onClick={() => setEdit(o)} aria-label="Change price" data-testid={`price-${o.id}`}>
              {exactPx(orderPrice(o))} {o.priceEffect === 'Credit' ? 'CR' : o.legs.length > 1 ? 'DB' : ''}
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
      {done.map((o) => (
        <div key={o.id} className="tr" style={{ minHeight: 42 }}>
          <div className="col" style={{ flex: 1, paddingTop: 5, paddingBottom: 5 }}>
            <span style={{ fontSize: 12.5 }}>{orderWords(o)}</span>
            <span className="faint" style={{ fontSize: 10.5 }}>
              {o.status}
              {o.rejectReason ? ` · ${o.rejectReason}` : ''}
            </span>
            <CancelState order={o} />
          </div>
          <span className={o.status === 'Filled' ? 'up' : 'muted'} style={{ fontSize: 12 }}>
            {px(o.legs[0]?.fills?.[0]?.price ?? o.price)}
          </span>
        </div>
      ))}
      <ChangePrice order={edit} onDone={() => setEdit(null)} />
    </div>
  )
}

/** Which account the app shows and trades. Only for logins with more than one. */
function AccountPicker() {
  const a = useStore(account)
  const all = a?.accounts ?? []
  if (all.length < 2) return null
  return (
    <div className="row" style={{ gap: 6, flexWrap: 'wrap', paddingTop: 8 }} data-testid="account-picker">
      {all.map((x) => (
        <button key={x.accountNumber} type="button" className={x.accountNumber === a?.accountNumber ? 'chip chipOn' : 'chip'} onClick={() => selectAccount(x.accountNumber)}>
          {x.nickname || 'Account'} {tail(x.accountNumber)}
        </button>
      ))}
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
      <div className="section">
        <AccountLine compactLine />
        <AccountPicker />
      </div>
      <div className="paneHead">
        <button type="button" className={tab === 'positions' ? 'chip chipOn' : 'chip'} onClick={() => setTab('positions')}>
          POSITIONS · {a?.positions.length ?? 0}
        </button>
        <button type="button" className={tab === 'orders' ? 'chip chipOn' : 'chip'} onClick={() => setTab('orders')} data-testid="tab-orders">
          ORDERS · {working}
          {unresolved ? ' !' : ''}
        </button>
        <span className="grow" />
        <span className="faint" style={{ fontSize: 11 }}>
          {a?.balances ? `cash ${compact(a.balances.cash)}` : ''}
        </span>
      </div>
      {tab === 'positions' ? <Positions /> : <Orders />}
    </div>
  )
}

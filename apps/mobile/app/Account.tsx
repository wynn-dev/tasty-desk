// Account line, positions (grouped by underlying, P/L day/open, greeks) and
// orders (working with swipe-to-cancel and change-price, filled today).
import { optionLabel } from '@tasty-desk/core/symbols'
import type { Order, Position } from '@tasty-desk/core/types'
import * as UI from 'one/ui'
import { useEffect, useMemo, useState } from 'react'
import { conn } from '../lib/conn'
import { account, instrumentOf } from '../lib/data'
import { biometry } from '../lib/device'
import { compact, dir, money, pnl, px } from '../lib/format'
import { tradeGate } from '../lib/gate'
import { haptic } from '../lib/haptics'
import { cancelOrder, isWorking, replacePrice } from '../lib/orders'
import { groupPositions, viewOf } from '../lib/pnl'
import { getQuote, quoteTick } from '../lib/quotes'
import { selectSymbol } from '../lib/state'
import { useStore } from '../lib/store'
import { useQuoteSubs } from '../lib/subs'
import { Empty, KV } from './bits'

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

function usePositions(): Position[] {
  const a = useStore(account)
  return useMemo(() => (a ? a.positions.filter((p) => !a.selected || p.accountNumber === a.selected) : []), [a])
}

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
      {a?.selected && !compactLine ? <KV k="Account" v={`…${a.selected.slice(-4)}`} /> : null}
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

function orderText(o: Order) {
  return o.legs
    .map((l) => `${l.action.replace(' to ', ' ').toUpperCase()} ${l.remainingQuantity ?? l.quantity} ${l.instrumentType.includes('Option') ? optionLabel(l.symbol) : l.symbol}`)
    .join(' / ')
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
  async function cancel(o: Order) {
    setError(null)
    try {
      const r = await cancelOrder(o)
      if (!r.ok) throw new Error(r.error ?? 'Cancel was refused')
      haptic.success()
    } catch (e) {
      haptic.error()
      setError((e as Error).message)
    }
  }
  return (
    <div className="col scroll grow" data-testid={testID}>
      {error ? <div className="banner bannerErr">{error}</div> : null}
      {!gate.canModify && gate.reason && working.length ? <div className="banner bannerWarn">{gate.reason}</div> : null}
      <span className="lbl" style={{ padding: '10px 12px 4px' }}>
        Working · {working.length}
      </span>
      {!working.length ? <Empty>No working orders.</Empty> : null}
      {working.map((o) => {
        const row = (
          <div className="tr" style={{ minHeight: 48, gap: 8 }} data-testid={`order-${o.id}`}>
            <div className="col" style={{ flex: 1, paddingTop: 6, paddingBottom: 6 }}>
              <span style={{ fontSize: 12.5, fontWeight: 600 }}>{orderText(o)}</span>
              <span className="faint" style={{ fontSize: 10.5 }}>
                {o.orderType.toUpperCase()} · {String(o.timeInForce).toUpperCase()} · {o.status}
                {o.complexOrderTag ? ` · ${o.complexOrderTag}` : ''}
              </span>
            </div>
            <button type="button" className="chip" disabled={!gate.canModify || o.orderType === 'Market'} onClick={() => setEdit(o)} aria-label="Change price">
              {px(o.orderType === 'Stop' ? o.stopTrigger : o.price)} {o.priceEffect === 'Credit' ? 'CR' : o.legs.length > 1 ? 'DB' : ''}
            </button>
          </div>
        )
        return gate.canModify && o.cancellable ? (
          <UI.Swipeable.Root key={o.id}>
            {row}
            <UI.Swipeable.Actions edge="trailing">
              <UI.Swipeable.Action destructive onAction={() => void cancel(o)}>
                Cancel
              </UI.Swipeable.Action>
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
            <span style={{ fontSize: 12.5 }}>{orderText(o)}</span>
            <span className="faint" style={{ fontSize: 10.5 }}>
              {o.status}
              {o.rejectReason ? ` · ${o.rejectReason}` : ''}
            </span>
          </div>
          <span className={o.status === 'Filled' ? 'up' : 'muted'} style={{ fontSize: 12 }}>
            {px(o.legs[0]?.fills?.[0]?.price ?? o.price)}
          </span>
        </div>
      ))}
      <ReplaceSheet order={edit} onClose={() => setEdit(null)} />
    </div>
  )
}

function ReplaceSheet({ order, onClose }: { order: Order | null; onClose: () => void }) {
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    setText(order ? String((order.orderType === 'Stop' ? order.stopTrigger : order.price) ?? '') : '')
    setError(null)
    setBusy(false)
  }, [order])
  if (!order) return null
  const price = Number(text)
  const old = order.orderType === 'Stop' ? order.stopTrigger : order.price
  return (
    <UI.Sheet.Root open onOpenChange={(o) => !o && !busy && onClose()} snapPoints={[0.5]}>
      <UI.Sheet.Viewport>
        <UI.Sheet.Popup>
          <div className="td sheetBody" style={{ padding: 16, gap: 12 }}>
            <UI.Sheet.Title>
              <span className="lbl">Change price</span>
            </UI.Sheet.Title>
            <span className="strong">{orderText(order)}</span>
            <div className="row" style={{ gap: 8 }}>
              <button type="button" className="btn" onClick={() => setText((t) => String(Number((Number(t) - 0.05).toFixed(2))))}>
                −0.05
              </button>
              <input className="input" style={{ flex: 1, textAlign: 'center' }} inputMode="decimal" value={text} aria-label="New price" onChange={(e) => setText((e.target as HTMLInputElement).value)} />
              <button type="button" className="btn" onClick={() => setText((t) => String(Number((Number(t) + 0.05).toFixed(2))))}>
                +0.05
              </button>
            </div>
            {error ? <span className="down">{error}</span> : null}
            <button
              type="button"
              className="btn btnPrimary"
              style={{ height: 48 }}
              disabled={busy || !(price >= 0) || price === old}
              onClick={async () => {
                setBusy(true)
                setError(null)
                try {
                  const r = await replacePrice(order, price)
                  if (!r.ok) throw new Error(r.error ?? 'Rejected')
                  haptic.success()
                  onClose()
                } catch (e) {
                  haptic.error()
                  setError((e as Error).message)
                  setBusy(false)
                }
              }}
            >
              {px(old)} → {px(price)} · {biometry().name}
            </button>
          </div>
        </UI.Sheet.Popup>
      </UI.Sheet.Viewport>
    </UI.Sheet.Root>
  )
}

export function AccountScreen() {
  const [tab, setTab] = useState<'positions' | 'orders'>('positions')
  const a = useStore(account)
  const working = (a?.orders ?? []).filter(isWorking).length
  return (
    <div className="panel grow">
      <div className="section">
        <AccountLine compactLine />
      </div>
      <div className="paneHead">
        <button type="button" className={tab === 'positions' ? 'chip chipOn' : 'chip'} onClick={() => setTab('positions')}>
          POSITIONS · {a?.positions.length ?? 0}
        </button>
        <button type="button" className={tab === 'orders' ? 'chip chipOn' : 'chip'} onClick={() => setTab('orders')} data-testid="tab-orders">
          ORDERS · {working}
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

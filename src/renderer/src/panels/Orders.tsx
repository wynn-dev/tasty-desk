import { memo, useState } from 'react'
import { isOption, optionLabel } from '@shared/symbols'
import type { Order, OrderType, TimeInForce } from '@shared/types'
import { tasty } from '../api'
import { cleanError, Empty, LinkPicker, Seg, Toolbar } from '../components/common'
import { fmtQty } from '../format'
import { useAccount, useSettings } from '../store/app'
import type { BaseParams, PanelProps } from './types'

const WORKING = new Set(['Received', 'Routed', 'In Flight', 'Live', 'Cancel Requested', 'Replace Requested', 'Contingent'])

export interface OrdersParams extends BaseParams {
  filter?: 'working' | 'filled' | 'all'
}

function legText(o: Order) {
  return o.legs
    .map((l) => `${l.action} ${fmtQty(l.quantity)} ${isOption(l.instrumentType) ? optionLabel(l.symbol) : l.symbol}`)
    .join(' / ')
}

function priceText(o: Order) {
  const parts: string[] = []
  if (o.stopTrigger !== undefined) parts.push(`stop ${o.stopTrigger}`)
  if (o.price !== undefined) parts.push(`${o.price}${o.priceEffect ? ` ${o.priceEffect === 'Debit' ? 'db' : 'cr'}` : ''}`)
  return parts.join(' / ') || 'MKT'
}

function avgFill(o: Order): string {
  let qty = 0
  let notional = 0
  for (const l of o.legs) for (const f of l.fills ?? []) {
    qty += f.quantity
    notional += f.price * f.quantity
  }
  return qty ? (notional / qty).toFixed(2) : ''
}

const Row = memo(function Row({ o }: { o: Order }) {
  const [editing, setEditing] = useState(false)
  const [price, setPrice] = useState(o.price?.toString() ?? '')
  const [err, setErr] = useState<string | null>(null)
  const working = WORKING.has(o.status)
  const readOnly = !!useSettings()?.readOnly

  const replace = async () => {
    const p = Number(price)
    if (!(p >= 0)) return
    setErr(null)
    const res = await tasty.replace(o.id, {
      orderType: o.orderType as OrderType,
      timeInForce: o.timeInForce as TimeInForce,
      price: o.orderType === 'Stop' ? undefined : p,
      priceEffect: o.priceEffect,
      stopTrigger: o.orderType === 'Stop' ? p : o.stopTrigger,
      gtcDate: o.gtcDate,
      legs: o.legs.map((l) => ({ instrumentType: l.instrumentType, symbol: l.symbol, quantity: l.quantity, action: l.action }))
    })
    if (!res.ok) setErr(res.error ?? 'Replace failed')
    else setEditing(false)
  }

  const time = o.receivedAt ? new Date(o.receivedAt).toLocaleTimeString([], { hour12: false }) : ''
  return (
    <tr className={working ? '' : 'dim'} title={o.rejectReason ?? err ?? undefined}>
      <td className="muted">{time}</td>
      <td className="sym wrap">{legText(o)}</td>
      <td>{o.orderType}</td>
      <td className="num">
        {editing ? (
          <input
            className="inline-num"
            autoFocus
            value={price}
            onChange={(e) => setPrice(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void replace()
              if (e.key === 'Escape') setEditing(false)
            }}
          />
        ) : (
          <span className={o.editable ? 'clickable' : ''} onClick={() => o.editable && working && !readOnly && setEditing(true)} title={o.editable ? 'Click to change price' : undefined}>
            {priceText(o)}
          </span>
        )}
      </td>
      <td>{o.timeInForce}</td>
      <td className={`status status-${o.status.replace(/\s/g, '-').toLowerCase()}`}>
        {o.status}
        {o.complexOrderTag ? <span className="muted"> · {o.complexOrderTag.split('::')[0]}</span> : null}
        {err ? <span className="down"> · {err}</span> : null}
      </td>
      <td className="num">{avgFill(o)}</td>
      <td className="actions">
        {working && o.cancellable && (
          <button
            className="small danger"
            disabled={readOnly}
            title={readOnly ? 'Read-only mode' : undefined}
            onClick={() => void tasty.cancel(o.id).then((r) => !r.ok && setErr(r.error ?? 'Cancel failed'))}
          >
            Cancel
          </button>
        )}
        {working && o.complexOrderId && (
          <button
            className="small"
            disabled={readOnly}
            title={readOnly ? 'Read-only mode' : 'Cancel the whole bracket'}
            onClick={() => void tasty.cancelComplex(o.complexOrderId!).then((r) => !r.ok && setErr(r.error ?? 'Cancel failed'))}
          >
            Cancel bracket
          </button>
        )}
      </td>
    </tr>
  )
})

export function Orders({ params, update }: PanelProps<OrdersParams>) {
  const { orders } = useAccount()
  const filter = params.filter ?? 'working'
  const [err, setErr] = useState<string | null>(null)
  const shown = orders.filter((o) =>
    filter === 'all' ? true : filter === 'working' ? WORKING.has(o.status) : o.status === 'Filled'
  )
  const working = orders.filter((o) => WORKING.has(o.status) && o.cancellable)
  const readOnly = !!useSettings()?.readOnly

  const cancelAll = async () => {
    if (!working.length || !confirm(`Cancel ${working.length} working order(s)?`)) return
    const results = await Promise.all(working.map((o) => tasty.cancel(o.id)))
    const failed = results.filter((r) => !r.ok)
    setErr(failed.length ? `${failed.length} cancel(s) failed: ${failed[0].error}` : null)
  }

  return (
    <div className="panel">
      <Toolbar>
        <LinkPicker value={params.link} onChange={(link) => update({ link })} />
        <Seg
          value={filter}
          onChange={(f) => update({ filter: f })}
          options={[
            { v: 'working', label: `Working (${orders.filter((o) => WORKING.has(o.status)).length})` },
            { v: 'filled', label: 'Filled' },
            { v: 'all', label: 'All' }
          ]}
        />
        <span className="spacer" />
        <button className="danger" disabled={!working.length || readOnly} title={readOnly ? 'Read-only mode' : undefined} onClick={() => void cancelAll().catch((e) => setErr(cleanError(e)))}>
          Cancel all
        </button>
      </Toolbar>
      {err && <div className="error-box">{err}</div>}
      {!shown.length ? (
        <Empty>No {filter === 'all' ? '' : filter} orders</Empty>
      ) : (
        <div className="scroll">
          <table className="grid">
            <thead>
              <tr>
                <th>Time</th>
                <th>Order</th>
                <th>Type</th>
                <th className="num">Price</th>
                <th>TIF</th>
                <th>Status</th>
                <th className="num">Fill</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {shown.map((o) => (
                <Row key={o.id} o={o} />
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}

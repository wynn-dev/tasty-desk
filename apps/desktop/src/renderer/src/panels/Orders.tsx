import { memo, useEffect, useRef, useState } from 'react'
import { shownVersion } from '@shared/cancels'
import { isOption, optionLabel } from '@shared/symbols'
import { cancelFailure, followed, unseenFailure, type CancelTarget } from '@shared/cancels'
import type { CancelJobResult } from '@shared/ipc'
import type { Order, OrderIntent, OrderType, TimeInForce } from '@shared/types'
import { tasty } from '../api'
import { CancelDialog } from '../components/CancelDialog'
import { Confirm } from '../components/Confirm'
import { cleanError, Empty, LinkPicker, Seg, Toolbar } from '../components/common'
import { fmtExact, fmtQty } from '../format'
import { batchStatus, ENV_NAME, frozenPrice, UNSAVED_TEXT } from '../orders'
import { putIntent, useAccount, useIntents, useSettings } from '../store/app'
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
  for (const l of o.legs)
    for (const f of l.fills ?? []) {
      qty += f.quantity
      notional += f.price * f.quantity
    }
  return qty ? (notional / qty).toFixed(2) : ''
}

const Row = memo(function Row({ o, onCancelBracket }: { o: Order; onCancelBracket: (t: CancelTarget) => void }) {
  const [editing, setEditing] = useState(false)
  const [price, setPrice] = useState(o.price?.toString() ?? '')
  const [err, setErr] = useState<string | null>(null)
  const [change, setChange] = useState<OrderIntent | null>(null)
  const [busy, setBusy] = useState(false)
  const working = WORKING.has(o.status)
  const readOnly = !!useSettings()?.readOnly
  /** bumps whenever a review becomes outdated: an answer for an older token is dropped */
  const reviewToken = useRef(0)
  // The order changed materially (status, price, type, time in force, fills):
  // a review of what it was is void, whether shown or still on its way (H13).
  const material = `${o.status}|${o.price}|${o.stopTrigger}|${o.orderType}|${o.timeInForce}|${o.legs.map((l) => `${l.quantity}/${l.remainingQuantity}`).join(',')}`
  const lastMaterial = useRef(material)
  /** a confirmed change is on its way: the order changing is its expected result */
  const sending = useRef(false)
  useEffect(() => {
    if (lastMaterial.current === material) return
    lastMaterial.current = material
    if (sending.current) return
    reviewToken.current++
    setChange((c) => {
      if (c) setErr('The order changed while its change was being reviewed; review it again.')
      return null
    })
    setBusy(false)
  }, [material])

  // Step 1: review the change on the server (a replace intent with its dry-run).
  const reviewChange = async () => {
    const p = Number(price)
    if (!(p >= 0) || busy) return
    setErr(null)
    setBusy(true)
    const token = ++reviewToken.current
    try {
      const i = await tasty.preview({
        accountNumber: o.accountNumber,
        operation: 'replace',
        orderId: o.id,
        changes: {
          orderType: o.orderType as OrderType,
          timeInForce: o.timeInForce as TimeInForce,
          price: o.orderType === 'Stop' ? undefined : p,
          priceEffect: o.priceEffect,
          stopTrigger: o.orderType === 'Stop' ? p : o.stopTrigger,
          gtcDate: o.gtcDate
        },
        clientRequestId: crypto.randomUUID()
      })
      if (token !== reviewToken.current) return
      if (i.outcome !== 'reviewed') setErr(i.error ?? 'The change did not pass review')
      else setChange(i)
    } catch (e) {
      if (token === reviewToken.current) setErr(cleanError(e))
    } finally {
      if (token === reviewToken.current) setBusy(false)
    }
  }

  // Step 2: send exactly the reviewed change.
  const sendChange = async () => {
    if (!change || busy || sending.current) return
    sending.current = true
    setBusy(true)
    try {
      const r = await tasty.submitIntent({ intentId: change.id, accountNumber: change.accountNumber })
      putIntent(r)
      if (r.outcome === 'accepted' || r.outcome === 'pending') setEditing(false)
      // an unknown one has its own row until the server says what happened
      else if (r.outcome !== 'unknown') setErr(r.error ?? `Change ${r.outcome}`)
    } catch (e) {
      setErr(cleanError(e))
    } finally {
      sending.current = false
      setChange(null)
      setBusy(false)
    }
  }

  /** synchronous per-row latch: a double click sends one cancel (M1) */
  const cancelling = useRef(false)
  const [cancelBusy, setCancelBusy] = useState(false)
  const cancel = async () => {
    if (cancelling.current) return
    cancelling.current = true
    setCancelBusy(true)
    setErr(null)
    try {
      const r = await tasty.cancelOrder({ accountNumber: o.accountNumber, orderId: o.id })
      putIntent(r)
      // An unknown outcome, a fill or a late result shows from the intent itself, as it changes.
      const failed = cancelFailure(r)
      if (failed) setErr(`Cancel ${failed}`)
    } catch (e) {
      setErr(cleanError(e))
    } finally {
      cancelling.current = false
      setCancelBusy(false)
    }
  }

  const time = o.receivedAt ? new Date(o.receivedAt).toLocaleTimeString([], { hour12: false }) : ''
  return (
    <>
    <tr className={working ? '' : 'dim'} title={o.rejectReason ?? err ?? undefined}>
      <td className="muted">{time}</td>
      <td className="sym wrap">{legText(o)}</td>
      <td>{o.orderType}</td>
      <td className="num">
        {editing ? (
          change ? (
            <b className="frozen-price">{fmtExact(frozenPrice(change))}</b>
          ) : (
            <input
              className="inline-num"
              autoFocus
              value={price}
              readOnly={busy}
              aria-busy={busy}
              onChange={(e) => setPrice(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.repeat) void reviewChange()
                if (e.key === 'Escape') setEditing(false)
              }}
            />
          )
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
          <button className="small danger" disabled={readOnly || cancelBusy} title={readOnly ? 'Read-only mode' : undefined} onClick={() => void cancel()}>
            Cancel
          </button>
        )}
        {working && o.complexOrderId && (
          <button
            className="small"
            disabled={readOnly || cancelBusy}
            title={readOnly ? 'Read-only mode' : 'Cancel the whole bracket'}
            onClick={() => onCancelBracket({ accountNumber: o.accountNumber, complexOrderId: o.complexOrderId })}
          >
            Cancel bracket
          </button>
        )}
      </td>
    </tr>
    {editing && change && (
      // The exact change Send will send, visibly: price, account, environment, warnings (H13).
      <tr className="frozen-change-row">
        <td colSpan={8}>
          <div className="frozen-change" data-intent={change.id}>
            <div>
              <b>
                Change #{o.id} to {fmtExact(frozenPrice(change))}
              </b>{' '}
              · account {change.accountNumber} · {ENV_NAME[change.env] ?? change.env}
            </div>
            {change.summary.map((l, i) => (
              <div key={i} className="muted">
                {l}
              </div>
            ))}
            {change.warnings.map((w, i) => (
              <div key={`w${i}`} className="warn">
                {w.message}
              </div>
            ))}
            <span className="inline-confirm">
              <button className="small primary" disabled={busy} onClick={() => void sendChange()}>
                Send change{change.env === 'production' ? ' · LIVE' : ''}
              </button>
              <button className="small ghost" disabled={busy} onClick={() => (setChange(null), setEditing(false))}>
                Discard
              </button>
            </span>
          </div>
        </td>
      </tr>
    )}
    </>
  )
})

/**
 * Order actions sent but not settled: pending, or unknown and not acknowledged.
 * An unknown cancel whose order a recheck still shows working stays even when
 * acknowledged: this is the only place another cancel can be sent from.
 * One that was unknown and then turned out to have failed is reported until
 * dismissed, except `reported`: the intents the panel already reports itself.
 */
function InFlight({ account, reported }: { account?: string; reported: Set<string | undefined> }) {
  const intents = useIntents()
  const [busy, setBusy] = useState<string | null>(null)
  /** per intent: why its last button did nothing */
  const [actErrs, setActErrs] = useState<Record<string, string | undefined>>({})
  /** another cancel under review, the unknown one it follows, and which of its choices it is */
  const [again, setAgain] = useState<{ first: string; orderId?: string; review: OrderIntent } | null>(null)
  /** per account: the other cancel, once sent (followed until it settles: an unknown one has its row, a fill its own notice), or why there was none */
  const [notes, setNotes] = useState<Record<string, { sentId?: string; failed?: string }>>({})
  const { sentId, failed } = notes[account ?? ''] ?? {}
  const note = (acct: string, n: { sentId?: string; failed?: string }) => setNotes((all) => ({ ...all, [acct]: n }))
  const sending = useRef(false)
  /** `sending` for the dialog; not `busy`, which another row's Recheck clears when it ends */
  const [submitting, setSubmitting] = useState(false)
  const readOnly = !!useSettings()?.readOnly
  const open = [...intents.values()]
    .filter((i) => i.accountNumber === account && (i.outcome === 'pending' || (i.outcome === 'unknown' && (!i.acknowledgedAt || i.cancelAgain))))
    .sort((a, b) => b.createdAt - a.createdAt)
  const late = [...intents.values()].filter((i) => i.accountNumber === account && i.id !== sentId && !reported.has(i.id) && unseenFailure(i))
  const last = sentId ? intents.get(sentId) : undefined
  const lastFailed = last && cancelFailure(last)
  const err = failed ?? (lastFailed ? `Cancel: ${lastFailed}` : null)
  // The offer is withdrawn as soon as the server takes it back (the order changed, or a later recheck could not confirm it).
  const withdrawn = !!again && !intents.get(again.first)?.cancelAgain?.some((c) => c.orderId === again.orderId) && !sending.current
  useEffect(() => {
    if (!withdrawn) return
    setAgain(null)
    note(again.review.accountNumber, { failed: 'It is no longer confirmed what still works, so the other cancel was not sent. Recheck to see it.' })
  }, [withdrawn])
  if (!open.length && !late.length && !again && !err) return null
  const reviewAgain = async (first: OrderIntent, orderId?: string) => {
    if (busy) return
    setBusy(first.id)
    note(first.accountNumber, {})
    try {
      const review = await tasty.reviewCancelAgain(first.id, orderId)
      putIntent(review)
      if (review.outcome === 'reviewed') setAgain({ first: first.id, orderId, review })
      else note(first.accountNumber, { failed: review.error ?? `Cancel ${review.outcome}` })
    } catch (e) {
      note(first.accountNumber, { failed: cleanError(e) })
    } finally {
      setBusy(null)
    }
  }
  // Exactly the reviewed cancel, once, through the same gate as any reviewed order.
  const sendAgain = async () => {
    if (!again || sending.current) return
    sending.current = true
    setSubmitting(true)
    setBusy(again.first)
    try {
      const r = await tasty.submitIntent({ intentId: again.review.id, accountNumber: again.review.accountNumber })
      putIntent(r)
      note(r.accountNumber, { sentId: r.id })
    } catch (e) {
      note(again.review.accountNumber, { failed: cleanError(e) })
    } finally {
      sending.current = false
      setSubmitting(false)
      setAgain(null)
      setBusy(null)
    }
  }
  const act = (id: string, what: string, fn: () => Promise<OrderIntent>) => {
    setBusy(id)
    const failed = (why?: string) => setActErrs((all) => ({ ...all, [id]: why }))
    failed()
    void fn()
      .then(putIntent, (e) => failed(`${what} failed: ${cleanError(e)}`))
      .finally(() => setBusy(null))
  }
  return (
    <div className="inflight">
      {open.map((i) => (
        <div key={i.id} className={`inflight-row ${i.outcome === 'unknown' ? 'warn-box' : ''}`} data-intent={i.id}>
          <b>{i.gone ? 'No longer exists' : i.outcome === 'unknown' ? 'Outcome unknown' : 'Sending'}</b> {i.operation} · {i.summary[0]}
          <span className="muted">
            {' '}
            · account {i.accountNumber} · ref {i.externalIdentifier ?? i.id}
            {i.lastCheckAt ? ` · checked ${new Date(i.lastCheckAt).toLocaleTimeString([], { hour12: false })}${i.lastCheckComplete === false ? ' (incomplete)' : ''}` : ''}
          </span>
          {i.outcome === 'unknown' && (
            <>
              {!i.gone && <span className="muted"> · never resent automatically{i.cancelAgain ? ` · ${i.cancelAgain[0].orderId ? i.cancelAgain.map((c) => `#${c.orderId}`).join(', ') : i.targetComplexOrderId ? 'an order of the group is' : 'the order is'} still working` : ''}</span>}
              {i.error && <div className="muted">{i.error}</div>}
              {!i.gone && (
                <button className="small" disabled={busy === i.id} onClick={() => act(i.id, 'Recheck', () => tasty.recheckIntent(i.id))}>
                  Recheck
                </button>
              )}
              {i.cancelAgain?.map(({ orderId }) => (
                // stays enabled during its own review: a disabled button loses the focus the dialog gives back
                <button key={orderId ?? ''} className="small danger" disabled={readOnly || (!!busy && busy !== i.id)} title={readOnly ? 'Read-only mode' : orderId ? 'Review a cancel of this order only' : 'Review another cancel of what is still working'} onClick={() => void reviewAgain(i, orderId)}>
                  {orderId ? `Cancel only #${orderId}…` : 'Cancel again…'}
                </button>
              ))}
              {!i.acknowledgedAt && (
                <button className="small ghost" disabled={busy === i.id} title="Hide this warning (the record stays)" onClick={() => act(i.id, 'Acknowledge', () => tasty.acknowledgeIntent(i.id, shownVersion(i)))}>
                  Acknowledge
                </button>
              )}
            </>
          )}
          {i.unsaved && <div className="warn">This {UNSAVED_TEXT}.</div>}
          {actErrs[i.id] && <div className="down">{actErrs[i.id]}</div>}
        </div>
      ))}
      {late.map((i) => (
        <div key={i.id} className="error-box" data-intent={i.id}>
          {i.summary[0]} did not go through: {cancelFailure(i)}
          {i.unsaved && ` · This ${UNSAVED_TEXT}.`}
          {actErrs[i.id] && ` · ${actErrs[i.id]}`}
          <button className="small ghost" onClick={() => act(i.id, 'Dismiss', () => tasty.acknowledgeIntent(i.id, shownVersion(i)))}>
            Dismiss
          </button>
        </div>
      ))}
      {err && (
        <div className="error-box">
          {err}
          <button className="small ghost" onClick={() => note(account ?? '', {})}>
            Dismiss
          </button>
        </div>
      )}
      {again && (
        <Confirm title="Send another cancel?" confirmLabel="Send another cancel" danger sending={submitting} onConfirm={() => void sendAgain()} onCancel={() => setAgain(null)}>
          {again.review.summary.map((l, n) => (
            <p key={n}>{l}</p>
          ))}
          <p>{ENV_NAME[again.review.env] ?? again.review.env}</p>
        </Confirm>
      )}
    </div>
  )
}

export function Orders({ params, update }: PanelProps<OrdersParams>) {
  const { orders, accountNumber, selected } = useAccount()
  const account = accountNumber ?? selected
  const filter = params.filter ?? 'working'
  /** what the cancel dialog asks about */
  const [asking, setAsking] = useState<CancelTarget[] | null>(null)
  /** the last confirmed batch of each account; what it shows follows each cancel's latest state */
  const [batches, setBatches] = useState<Record<string, CancelJobResult[]>>({})
  const batch = batches[account ?? ''] ?? []
  const shown = orders.filter((o) => (filter === 'all' ? true : filter === 'working' ? WORKING.has(o.status) : o.status === 'Filled'))
  const working = orders.filter((o) => WORKING.has(o.status) && o.cancellable && o.status !== 'Cancel Requested')
  const readOnly = !!useSettings()?.readOnly

  // One request per bracket (its complex id), one per standalone order: never a sibling twice (main drops repeats).
  const cancelAll = () => setAsking(working.map((o) => ({ accountNumber: o.accountNumber, ...(o.complexOrderId ? { complexOrderId: o.complexOrderId } : { orderId: o.id }) })))
  const intents = useIntents()
  const status = batchStatus(batch, intents)
  const reported = new Set(batch.map((r) => r.intent && followed(intents, r.intent.id)?.id))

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
        <button
          className="danger"
          disabled={!working.length || readOnly}
          title={readOnly ? 'Read-only mode' : undefined}
          onClick={cancelAll}
        >
          Cancel all
        </button>
      </Toolbar>
      <InFlight account={account} reported={reported} />
      {status.length > 0 && <div className="error-box">{status.join(' · ')}</div>}
      {asking && <CancelDialog targets={asking} onDone={(r) => setBatches((all) => ({ ...all, [asking[0].accountNumber]: r }))} onClose={() => setAsking(null)} />}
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
                <Row key={`${o.accountNumber}:${o.id}`} o={o} onCancelBracket={(t) => setAsking([t])} />
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}

import { Fragment, memo, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { shownVersion } from '@shared/cancels'
import { isDone, orderStatus, orderStatusText } from '@tasty-desk/core/orderStatus'
import { cancelTerms, intentTerms } from '@shared/terms'
import { nameOf } from '@shared/symbols'
import { cancelFailure, followed, unseenFailure, type CancelTarget } from '@shared/cancels'
import type { CancelJobResult } from '@shared/ipc'
import type { LinkColor, Order, OrderIntent, OrderType, TimeInForce } from '@shared/types'
import { tasty } from '../api'
import { ActButton } from '../components/ActButton'
import { CancelDialog } from '../components/CancelDialog'
import { Confirm } from '../components/Confirm'
import { cleanError, Empty, LinkPicker, Seg, Toolbar } from '../components/common'
import { fmtExact, fmtFill, fmtQty, fmtTimeET } from '../format'
import { batchStatus, ENV_NAME, frozenPrice } from '../orders'
import { linkTo, putIntent, useAccount, useIntents, useLacks, useSettings } from '../store/app'
import type { BaseParams, PanelProps } from './types'

export interface OrdersParams extends BaseParams {
  filter?: 'working' | 'filled' | 'all'
}

function legText(o: Order) {
  return o.legs
    .map((l) => `${l.action} ${fmtQty(l.quantity)} ${nameOf(l.symbol, l.instrumentType)}`)
    .join(' / ')
}

/** The same words, where a narrow panel breaks them: before a quantity, and after it only where it does not fit beside its symbol. */
function Legs({ o }: { o: Order }) {
  return o.legs.map((l, i) => {
    const [symbol, ...rest] = nameOf(l.symbol, l.instrumentType).split(' ')
    return (
      <Fragment key={i}>
        {i > 0 && ' / '}
        <span className="whole">{l.action}</span> <span className="what"><span className="whole">{`${fmtQty(l.quantity)} ${symbol}`}</span>{rest.map((w) => ` ${w}`).join('')}</span>
      </Fragment>
    )
  })
}

/**
 * Orders in columns, or each a block beside its buttons (`stacked`): in a small panel,
 * and wherever the columns would put a price under the buttons, whatever makes them wide.
 */
function arrange(box: HTMLElement) {
  const table = box.querySelector('table')!
  const { clientWidth: width, clientHeight: height } = box.closest('.panel')!
  const top = box.scrollTop
  table.classList.remove('stacked')
  const price = table.querySelector<HTMLElement>('th.price')!
  const buttons = table.querySelector<HTMLElement>('th:last-child')!
  const covered = price.offsetLeft + price.offsetWidth > box.clientWidth - buttons.offsetWidth
  table.classList.toggle('stacked', width <= 440 || (height <= 190 && width <= 640) || covered)
  box.scrollTop = top
}

function priceText(o: Order) {
  const parts: string[] = []
  if (o.stopTrigger !== undefined) parts.push(`stop ${fmtExact(o.stopTrigger)}`)
  if (o.price !== undefined) parts.push(`${fmtExact(o.price)}${o.priceEffect ? ` ${o.priceEffect === 'Debit' ? 'db' : 'cr'}` : ''}`)
  return parts.join(' / ') || 'MKT'
}

/** Why this device can neither change nor cancel orders, when it cannot. */
function useNoChanges(): string | undefined {
  const readOnly = !!useSettings()?.readOnly
  const noModify = useLacks('modify')
  return readOnly ? 'Read-only mode' : noModify ? 'This device has no modify permission: Server shows how to allow it' : undefined
}

const Row = memo(function Row({ o, bracket, link, onCancelBracket }: { o: Order; /** what Cancel bracket ends */ bracket: string; link: LinkColor; onCancelBracket: (t: CancelTarget) => void }) {
  const [editing, setEditing] = useState(false)
  const [price, setPrice] = useState('')
  /** the one price a change edits: the trigger of a stop, the limit of anything else */
  const isStop = o.orderType === 'Stop'
  const priceName = isStop ? 'stop trigger' : 'limit price'
  const [err, setErr] = useState<string | null>(null)
  const [change, setChange] = useState<OrderIntent | null>(null)
  const [busy, setBusy] = useState(false)
  const working = !isDone(o)
  const noChanges = useNoChanges()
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

  const startEdit = () => {
    setPrice(String((isStop ? o.stopTrigger : o.price) ?? ''))
    setErr(null)
    setEditing(true)
  }
  /** Leaves the order as it is; an answer to a review still on its way is dropped. */
  const discard = () => {
    reviewToken.current++
    setBusy(false)
    setChange(null)
    setErr(null)
    setEditing(false)
  }

  // Step 1: review the change on the server (a replace intent with its dry-run).
  const reviewChange = async () => {
    const p = Number(price)
    if (busy) return
    if (!price.trim() || !Number.isFinite(p) || p < 0) return setErr(`Enter a ${priceName}, for example ${fmtExact((isStop ? o.stopTrigger : o.price) ?? 1)}`)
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
          price: isStop ? undefined : p,
          priceEffect: o.priceEffect,
          stopTrigger: isStop ? p : o.stopTrigger,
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
  const sendChange = async (terms: string) => {
    if (!change || busy || sending.current) return
    sending.current = true
    setBusy(true)
    try {
      const r = await tasty.submitIntent({ intentId: change.id, accountNumber: change.accountNumber }, terms)
      putIntent(r)
      // an unknown one has its own row until the server says what happened
      if (['accepted', 'pending', 'unknown'].includes(r.outcome)) setEditing(false)
      else setErr(r.error ?? `Change ${r.outcome}`)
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
  const cancel = async (terms: string) => {
    if (cancelling.current) return
    cancelling.current = true
    setCancelBusy(true)
    setErr(null)
    try {
      const r = await tasty.cancelOrder({ accountNumber: o.accountNumber, orderId: o.id }, terms)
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

  const time = o.receivedAt ? fmtTimeET(Date.parse(o.receivedAt)) : ''
  const editable = o.editable && working && !noChanges
  return (
    <>
    <tr className={working ? '' : 'dim'} title={o.rejectReason ?? err ?? (time ? `Received ${time} ET` : undefined)}>
      <td className="muted">{time}</td>
      <td className="sym wrap">
        {link === 'none' ? (
          <Legs o={o} />
        ) : (
          <span key={`${link}:${o.underlying}`} className="link-symbol" title={`Show ${o.underlying} in linked panels`} onClick={() => linkTo(link, o.underlying)}>
            <Legs o={o} />
          </span>
        )}
      </td>
      <td>{o.orderType}</td>
      <td className="num wrap">
        {editing ? (
          change ? (
            <b className="frozen-price">{fmtExact(frozenPrice(change))}</b>
          ) : (
            <input
              className="inline-num"
              autoFocus
              aria-label={`New ${priceName}`}
              value={price}
              readOnly={busy}
              aria-busy={busy}
              onChange={(e) => (setPrice(e.target.value), setErr(null))}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.repeat) void reviewChange()
                if (e.key === 'Escape') discard()
              }}
            />
          )
        ) : (
          <span className={editable ? 'clickable' : ''} onClick={() => editable && startEdit()} title={editable ? `Click to change the ${priceName}` : o.editable && working ? noChanges : undefined}>
            {priceText(o).split(' / ').map((p, i) => (
              <Fragment key={i}>
                {i > 0 && ' / '}
                <span className="whole">{p}</span>
              </Fragment>
            ))}
          </span>
        )}
      </td>
      <td className="wrap">{o.timeInForce} {o.timeInForce === 'GTD' && <span className="whole">{o.gtcDate?.replace(/^\d\d(\d\d)-(\d\d)-(\d\d)$/, '$2/$3/$1') ?? '?'}</span>}</td>
      <td className={`status status-${o.status.replace(/\s/g, '-').toLowerCase()}`}>
        {orderStatusText(o)}
        {o.complexOrderTag ? <span className="muted"> · {o.complexOrderTag.split('::')[0]}</span> : null}
        {err && !(editing && !change) ? <span className="down"> · {err}</span> : null}
      </td>
      <td className="num">{fmtFill(o)}</td>
      <td className="actions">
        {working && o.cancellable && (
          <ActButton className="small danger" disabled={!!noChanges || cancelBusy} title={noChanges ?? `Cancel ${legText(o)}, ${priceText(o)}`} terms={cancelTerms([{ accountNumber: o.accountNumber, orderId: o.id }], [o])} onAct={(terms) => void cancel(terms)}>
            Cancel
          </ActButton>
        )}
        {working && o.complexOrderId && (
          <ActButton
            className="small"
            disabled={!!noChanges || cancelBusy}
            title={noChanges ?? 'Cancel the whole bracket'}
            terms={bracket}
            onAct={() => onCancelBracket({ accountNumber: o.accountNumber, complexOrderId: o.complexOrderId })}
          >
            Cancel bracket
          </ActButton>
        )}
      </td>
    </tr>
    {editing && !change && (
      <tr className="frozen-change-row">
        <td colSpan={8}>
          <div className="price-change">
            <span className={err ? 'down' : 'muted'}>{err ?? `New ${priceName}. The order stays as it is until a reviewed change is sent.`}</span>
            <span className="change-actions">
              <button className="small primary" disabled={busy} onClick={() => void reviewChange()}>
                {busy ? 'Checking…' : 'Review'}
              </button>
              <button className="small ghost" onClick={discard}>
                Discard
              </button>
            </span>
          </div>
        </td>
      </tr>
    )}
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
              <ActButton className="small primary" disabled={busy} terms={intentTerms(change, [o])} onAct={(terms) => void sendChange(terms)}>
                Send change{change.env === 'production' ? ' · LIVE' : ''}
              </ActButton>
              <button className="small ghost" disabled={busy} onClick={discard}>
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
  const noChanges = useNoChanges()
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
  const sendAgain = async (terms: string) => {
    if (!again || sending.current) return
    sending.current = true
    setSubmitting(true)
    setBusy(again.first)
    try {
      const r = await tasty.submitIntent({ intentId: again.review.id, accountNumber: again.review.accountNumber }, terms)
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
        // what to do comes first: it stays in view where the panel leaves this block one line
        <div key={i.id} className={`inflight-row ${i.outcome === 'unknown' ? 'warn-box' : ''}`} data-intent={i.id}>
          <div className="inflight-head">
            <b>{i.gone ? 'No longer exists' : i.outcome === 'unknown' ? <><span className="if-room">Outcome </span>unknown</> : 'Sending'}</b>
            {i.outcome === 'unknown' && (
              <>
                {!i.gone && (
                  <button className="small" disabled={busy === i.id} onClick={() => act(i.id, 'Recheck', () => tasty.recheckIntent(i.id))}>
                    Recheck
                  </button>
                )}
                {!i.acknowledgedAt && (
                  <button className="small ghost" disabled={busy === i.id} title="Hide this warning (the record stays)" onClick={() => act(i.id, 'Acknowledge', () => tasty.acknowledgeIntent(i.id, shownVersion(i), i.outcome))}>
                    Acknowledge
                  </button>
                )}
                {i.cancelAgain?.map(({ orderId }) => (
                  // stays enabled during its own review: a disabled button loses the focus the dialog gives back
                  <ActButton key={orderId ?? ''} className="small danger" disabled={!!noChanges || (!!busy && busy !== i.id)} title={noChanges ?? (orderId ? 'Review a cancel of this order only' : 'Review another cancel of what is still working')} terms={intentTerms(i, [])} onAct={() => void reviewAgain(i, orderId)}>
                    {orderId ? `Cancel only #${orderId}…` : 'Cancel again…'}
                  </ActButton>
                ))}
              </>
            )}
          </div>
          {actErrs[i.id] && <div className="down">{actErrs[i.id]}</div>}
          <div>
            {i.operation} · {i.summary[0]}
            <span className="muted">
              {' '}
              · account {i.accountNumber} · ref {i.externalIdentifier ?? i.id}
              {i.lastCheckAt ? ` · checked ${fmtTimeET(i.lastCheckAt)} ET${i.lastCheckComplete === false ? ' (incomplete)' : ''}` : ''}
              {i.outcome === 'unknown' && !i.gone && ` · never resent automatically${i.cancelAgain ? ` · ${i.cancelAgain[0].orderId ? i.cancelAgain.map((c) => `#${c.orderId}`).join(', ') : i.targetComplexOrderId ? 'an order of the group is' : 'the order is'} still working` : ''}`}
            </span>
          </div>
          {i.outcome === 'unknown' && i.error && <div className="muted">{i.error}</div>}
        </div>
      ))}
      {late.map((i) => (
        <div key={i.id} className="error-box" data-intent={i.id}>
          {i.summary[0]} did not go through: {cancelFailure(i)}
          {actErrs[i.id] && ` · ${actErrs[i.id]}`}
          <button className="small ghost" disabled={busy === i.id} onClick={() => act(i.id, 'Dismiss', () => tasty.acknowledgeIntent(i.id, shownVersion(i), i.outcome))}>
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
        <Confirm title="Send another cancel?" confirmLabel="Send another cancel" danger sending={submitting} terms={intentTerms(again.review, [])} onConfirm={(terms) => void sendAgain(terms)} onCancel={() => setAgain(null)}>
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
  const shown = orders.filter((o) => (filter === 'all' ? true : filter === 'working' ? !isDone(o) : orderStatus(o) === 'Filled'))
  // The server lists the last changed first. Rows with buttons keep their place: none may move under a press.
  if (filter === 'working') shown.sort((a, b) => Number(b.id) - Number(a.id))
  const working = orders.filter((o) => !isDone(o) && o.cancellable && o.status !== 'Cancel Requested')
  const noChanges = useNoChanges()

  // One request per bracket (its complex id), one per standalone order: never a sibling twice (main drops repeats).
  const all: CancelTarget[] = working.map((o) => ({ accountNumber: o.accountNumber, ...(o.complexOrderId ? { complexOrderId: o.complexOrderId } : { orderId: o.id }) }))
  const intents = useIntents()
  const status = batchStatus(batch, intents)
  const list = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const box = list.current
    if (!box) return
    arrange(box)
    const ro = new ResizeObserver(() => arrange(box))
    ro.observe(box)
    ro.observe(box.querySelector('th.price')!)
    return () => ro.disconnect()
  }, [orders, filter, account])
  const reported = new Set(batch.map((r) => r.intent && followed(intents, r.intent.id)?.id))

  return (
    <div className="panel">
      <Toolbar>
        <LinkPicker value={params.link} onChange={(link) => update({ link })} />
        <Seg
          value={filter}
          onChange={(f) => update({ filter: f })}
          options={[
            { v: 'working', label: `Working (${orders.filter((o) => !isDone(o)).length})` },
            { v: 'filled', label: 'Filled' },
            { v: 'all', label: 'All' }
          ]}
        />
        <span className="spacer" />
        <ActButton
          className="danger"
          disabled={!working.length || !!noChanges}
          title={noChanges}
          terms={cancelTerms(all, orders)}
          onAct={() => setAsking(all)}
        >
          Cancel all
        </ActButton>
      </Toolbar>
      <div className="notices">
        <InFlight account={account} reported={reported} />
        {status.length > 0 && <div className="error-box">{status.join(' · ')}</div>}
      </div>
      {asking && <CancelDialog targets={asking} onDone={(r) => setBatches((all) => ({ ...all, [asking[0].accountNumber]: r }))} onClose={() => setAsking(null)} />}
      {!shown.length ? (
        <Empty>No {filter === 'all' ? '' : filter} orders</Empty>
      ) : (
        <div className="scroll" ref={list}>
          <table className="grid orders">
            <thead>
              <tr>
                <th>Time ET</th>
                <th>Order</th>
                <th>Type</th>
                <th className="num price">Price</th>
                <th>TIF</th>
                <th>Status</th>
                <th className="num">Fill</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {shown.map((o) => (
                <Row key={`${o.accountNumber}:${o.id}`} o={o} bracket={o.complexOrderId ? cancelTerms([{ accountNumber: o.accountNumber, complexOrderId: o.complexOrderId }], orders) : ''} link={params.link} onCancelBracket={(t) => setAsking([t])} />
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}

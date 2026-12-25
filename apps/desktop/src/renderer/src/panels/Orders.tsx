import { Fragment, memo, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { isDone, isUnconfirmed, orderStatus, orderStatusText, unconfirmedText, wholeOrder } from '@tasty-desk/core/orderStatus'
import { canChangeOrder } from '@tasty-desk/core/orders'
import { contractOf, doubtText, orderListNotice, orderPrices, withKnownEffect } from '@tasty-desk/core/orderWords'
import { replacedText, replacements } from '@tasty-desk/core/replaced'
import { commaRefused, parsePrice, plainText, USE_POINT } from '@tasty-desk/core/typed'
import { intentTerms } from '@shared/terms'
import { noticeWords } from '@shared/results'
import { shownVersion, type CancelTarget } from '@shared/cancels'
import type { LinkColor, Order, OrderIntent, OrderType, TimeInForce } from '@shared/types'
import { showItems } from '../actions'
import { tasty } from '../api'
import { ActButton } from '../components/ActButton'
import { AskDismiss } from '../components/AskDismiss'
import { CancelDialog } from '../components/CancelDialog'
import { Confirm } from '../components/Confirm'
import { tableKeys, useRowMenu } from '../components/ContextMenu'
import { cleanError, Empty, LinkPicker, PanelId, Seg, Toolbar } from '../components/common'
import { NumberField } from '../components/NumberField'
import { fmtExact, fmtFill, fmtLeft, fmtTimeET } from '../format'
import { ENV_NAME, frozenPrice, mayBeOut } from '../orders'
import { linkTo, putIntent, showOrdersBox, useAccount, useIntents, useLacks, useOffline, useSettings, useStatus, useStop } from '../store/app'
import { copyTableItems } from '../tableText'
import type { BaseParams, PanelProps } from './types'

export interface OrdersParams extends BaseParams {
  filter?: 'working' | 'filled' | 'all'
}

const keyOf = (o: Order) => `${o.accountNumber}:${o.id}`

function legText(o: Order) {
  return wholeOrder(o)
    .legs.map((l) => `${l.action ?? '?'} ${fmtLeft(o, l)} ${contractOf(l)}`.trim())
    .join(' / ') || '(legs unknown)'
}

/** The same words, where a narrow panel breaks them: before a quantity, and after it only where it does not fit beside its symbol. */
function Legs({ o }: { o: Order }) {
  const { legs } = wholeOrder(o)
  if (!legs.length) return '(legs unknown)'
  return legs.map((l, i) => {
    const [symbol, ...rest] = contractOf(l).split(' ')
    return (
      <Fragment key={i}>
        {i > 0 && ' / '}
        <span className={`whole side-${l.action?.startsWith('Sell') ? 'sell' : l.action?.startsWith('Buy') ? 'buy' : 'none'}`}>{l.action ?? '?'}</span> <span className="what"><span className="whole">{`${fmtLeft(o, l)} ${symbol}`}</span>{rest.map((w) => ` ${w}`).join('')}</span>
      </Fragment>
    )
  })
}

/**
 * Orders in columns, or each a block beside its buttons (`stacked`): in a small panel,
 * and wherever the columns would put anything but the buttons under the buttons, whatever makes them wide.
 */
function arrange(box: HTMLElement) {
  const table = box.querySelector('table')!
  const { clientWidth: width, clientHeight: height } = box.closest('.panel')!
  // where the list is read, and the text of each review in it
  const read = [box, ...box.querySelectorAll('.says')].map((el) => [el, el.scrollTop] as const)
  const was = table.classList.contains('stacked')
  table.classList.remove('stacked')
  const last = table.querySelector<HTMLElement>('th.fill')!
  const buttons = table.querySelector<HTMLElement>('th:last-child')!
  // from the painted edges: each rounded by itself, columns that only touch the buttons would count as under them
  const covered = last.getBoundingClientRect().right > buttons.getBoundingClientRect().left + 1
  const stacked = table.classList.toggle('stacked', width <= 440 || (height <= 190 && width <= 640) || covered)
  for (const [el, top] of read) el.scrollTop = top
  // a review is never higher than the list
  const room = `${box.clientHeight}px`
  const resized = table.style.getPropertyValue('--room') !== room
  table.style.setProperty('--room', room)
  // rows of another height, or a lower list, would push an open change out of sight
  if (stacked !== was || resized) intoView(box.querySelector('.frozen-change-row'))
}

/** Why this device can neither change nor cancel orders, when it cannot. */
export function useNoChanges(): string | undefined {
  const readOnly = !!useSettings()?.readOnly
  const noModify = useLacks('modify')
  const offline = useOffline()
  return readOnly ? 'Read-only mode' : noModify ? 'This device has no modify permission: Server shows how to allow it' : offline
}

/**
 * A row that opens under an order comes into view with its buttons, wherever in the list that order is.
 * A review stays in view by itself: the list moves so that it does not lie over its order, where there is room for both.
 */
function intoView(row: Element | null) {
  if (!row) return
  const box = row.closest('.scroll')!
  row.scrollIntoView({ block: 'nearest' })
  const order = row.previousElementSibling!.getBoundingClientRect()
  const top = Math.max(box.getBoundingClientRect().top, box.querySelector('th')!.getBoundingClientRect().bottom)
  box.scrollTop += Math.max(0, Math.min(order.bottom - row.getBoundingClientRect().top, order.top - top))
}

/** `replacedBy`: the order in its place, while its own end is not reported yet; `unsure`: what to show while that is not known. */
const Row = memo(function Row({ o, replacedBy, unsure, link, lit, onCancel }: { o: Order; replacedBy?: string; unsure?: string; link: LinkColor; lit?: boolean; onCancel: (t: CancelTarget[]) => void }) {
  const [editing, setEditing] = useState(false)
  const [price, setPrice] = useState('')
  /** the one price a change edits: the trigger of a stop, the limit of anything else */
  const isStop = o.orderType === 'Stop'
  const priceName = isStop ? 'stop trigger' : 'limit price'
  const [err, setErr] = useState<string | null>(null)
  const [change, setChange] = useState<OrderIntent | null>(null)
  const [busy, setBusy] = useState(false)
  const offline = useOffline()
  const stop = useStop(change ? [change.id] : [])
  const shown = withKnownEffect(o, useIntents().values())
  const prices = orderPrices(shown)
  const working = !isDone(o) && !replacedBy
  const editable = working && canChangeOrder(o)
  const noChanges = useNoChanges()
  /** bumps whenever a review becomes outdated: an answer for an older token is dropped */
  const reviewToken = useRef(0)
  // The order changed materially (status, price, type, time in force, fills):
  // a review of what it was is void, whether shown or still on its way (H13).
  const material = `${o.status}|${replacedBy}|${o.price}|${o.stopTrigger}|${o.orderType}|${o.timeInForce}|${o.legs.map((l) => `${l.quantity}/${l.remainingQuantity}`).join(',')}`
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
  // one that ended or was replaced cannot be changed; what is on its way is answered first
  useEffect(() => {
    if (editable || busy) return
    if (!change) setErr(null)
    setChange(null)
    setEditing(false)
  }, [editable, busy])

  const startEdit = () => {
    const now = isStop ? o.stopTrigger : o.price
    setPrice(now === undefined ? '' : plainText(now))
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
    const p = parsePrice(price)
    if (busy) return
    if (commaRefused(price)) return setErr(USE_POINT)
    // only a spread's net price can be zero
    if (p === undefined || !Number.isFinite(p) || (p === 0 && (isStop || o.legs.length === 1))) return setErr(`Enter a ${priceName}, for example ${fmtExact((isStop ? o.stopTrigger : o.price) ?? 1)}`)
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

  // Step 2: send exactly the reviewed change. What came of it is in the app's results.
  const sendChange = async (terms: string) => {
    if (!change || busy || sending.current) return
    sending.current = true
    setBusy(true)
    try {
      const r = await tasty.submitIntent({ intentId: change.id, accountNumber: change.accountNumber }, terms)
      putIntent(r)
      // an unknown one has its own row until the server says what happened
      if (['accepted', 'pending', 'unknown'].includes(r.outcome)) setEditing(false)
    } catch {
      // the price stays, to try again
    } finally {
      sending.current = false
      setChange(null)
      setBusy(false)
    }
  }

  const received = Date.parse(o.receivedAt ?? '')
  const time = Number.isFinite(received) ? fmtTimeET(received) : ''
  const changeAllowed = editable && !noChanges
  const cancelThis = () => onCancel([{ accountNumber: o.accountNumber, orderId: o.id }])
  const cancelBracket = () => onCancel([{ accountNumber: o.accountNumber, complexOrderId: o.complexOrderId }])
  const onMenu = useRowMenu(
    (row) => ({
      title: `#${o.id} ${legText(o)}`,
      detail: prices.join(' / '),
      items: [
        editable && { label: `Change the ${priceName}…`, disabled: noChanges ?? (editing ? 'Its price is already being changed.' : undefined), act: startEdit },
        working && o.cancellable && { label: 'Cancel order…', disabled: noChanges, danger: true, act: cancelThis },
        working && !!o.complexOrderId && { label: 'Cancel the whole bracket…', disabled: noChanges, danger: true, act: cancelBracket },
        'line',
        ...showItems(link, o.underlying),
        'line',
        { label: 'Copy order number', act: () => tasty.copyText(o.id) },
        ...copyTableItems(row)
      ]
    }),
    `Order #${o.id} is no longer in this list.`
  )
  return (
    <>
    <tr tabIndex={-1} data-key={keyOf(o)} className={`${working ? '' : 'dim'}${lit ? ' lit' : ''}`} onContextMenu={onMenu} title={[o.rejectReason ?? err, doubtText(o)].filter(Boolean).join(' · ') || (time ? `Received ${time} ET` : undefined)}>
      <td className="muted">{time}</td>
      <td className="sym wrap">
        <span className="muted">#{o.id}</span>{' '}
        {link === 'none' ? (
          <Legs o={o} />
        ) : (
          <span key={`${link}:${o.underlying}`} className="link-symbol" title={`Show ${o.underlying} in linked panels`} onClick={() => linkTo(link, o.underlying)}>
            <Legs o={o} />
          </span>
        )}
      </td>
      <td>{o.orderType ?? 'Unknown'}</td>
      <td className="num wrap">
        {editing ? (
          change ? (
            <b className="frozen-price">{fmtExact(frozenPrice(change))}</b>
          ) : (
            <NumberField
              className="inline-num"
              autoFocus
              aria-label={`New ${priceName}`}
              text={price}
              readOnly={busy}
              aria-busy={busy}
              onText={(text) => (setPrice(text), setErr(null))}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.repeat) void reviewChange()
                if (e.key === 'Escape') discard()
              }}
            />
          )
        ) : (
          <span className={changeAllowed ? 'clickable' : ''} onClick={() => changeAllowed && startEdit()} title={changeAllowed ? `Click to change the ${priceName}` : editable ? noChanges : undefined}>
            {prices.map((p, i) => (
              <Fragment key={i}>
                {i > 0 && ' / '}
                <span className="whole">{p}</span>
              </Fragment>
            ))}
          </span>
        )}
      </td>
      <td className="wrap">{o.timeInForce ?? 'Unknown'} {o.timeInForce === 'GTD' && <span className="whole">{o.gtcDate?.replace(/^\d\d(\d\d)-(\d\d)-(\d\d)$/, '$2/$3/$1') ?? '?'}</span>}</td>
      <td className={replacedBy || unsure || isUnconfirmed(o) || typeof o.status !== 'string' || !o.status ? 'status' : `status status-${o.status.replace(/\s/g, '-').toLowerCase()}`}>
        {replacedBy ? replacedText(o, replacedBy) : (unsure ?? orderStatusText(o))}
        {o.complexOrderTag ? <span className="muted"> · {o.complexOrderTag.split('::')[0]}</span> : null}
        {err && !(editing && !change) ? <span className="down"> · {err}</span> : null}
      </td>
      <td className="num">{fmtFill(shown)}</td>
      <td className="actions">
        {working && o.cancellable && (
          <button className="small danger" disabled={!!noChanges} title={noChanges ?? `Cancel ${legText(o)}, ${prices.join(' / ')}${unconfirmedText(o)}`} onClick={cancelThis}>
            Cancel
          </button>
        )}
        {working && o.complexOrderId && (
          <button className="small" disabled={!!noChanges} title={noChanges ?? 'Cancel the whole bracket'} onClick={cancelBracket}>
            Cancel bracket
          </button>
        )}
      </td>
    </tr>
    {editing && !change && (
      <tr className="frozen-change-row" ref={intoView}>
        <td colSpan={8}>
          <div className="price-change">
            <span className={err ? 'down' : 'muted'}>{err ?? `New ${priceName}. The order stays as it is until a reviewed change is sent.`}</span>
            <span className="change-actions">
              <button className="small primary" disabled={busy || !!offline} title={offline} onClick={() => void reviewChange()}>
                {busy ? 'Checking…' : offline ? 'Offline' : 'Review'}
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
      <tr className="frozen-change-row under-review" ref={intoView}>
        <td colSpan={8}>
          <div className="frozen-change" data-intent={change.id}>
            <div className="says">
              <div>
                <b>
                  Change #{change.targetOrderId} to {fmtExact(frozenPrice(change))}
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
            </div>
            <span className="inline-confirm">
              <ActButton className="small primary" disabled={busy || !!offline} title={offline} terms={intentTerms(change)} onAct={(terms) => void sendChange(terms)}>
                {stop ? (offline ? 'Nothing sent yet…' : 'Sending…') : offline && !busy ? 'Offline' : `Send change${change.env === 'production' ? ' · LIVE' : ''}`}
              </ActButton>
              <button className="small ghost" disabled={busy && !stop} onClick={stop ?? discard}>
                {stop ? 'Stop' : 'Discard'}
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
 * Order actions sent but not settled: pending, or unknown and not dismissed.
 * An unknown cancel whose order a recheck still shows working stays even when
 * dismissed: this is the only place another cancel can be sent from.
 * What came of the rest is in the app's results.
 */
function InFlight({ account }: { account?: string }) {
  const intents = useIntents()
  const [busy, setBusy] = useState<string | null>(null)
  /** per intent: why its last button did nothing */
  const [actErrs, setActErrs] = useState<Record<string, string | undefined>>({})
  /** another cancel under review, the unknown one it follows, and which of its choices it is */
  const [again, setAgain] = useState<{ first: string; orderId?: string; review: OrderIntent } | null>(null)
  /** per account: why there was no other cancel to confirm */
  const [notes, setNotes] = useState<Record<string, string | undefined>>({})
  const err = notes[account ?? '']
  const note = (acct: string, failed?: string) => setNotes((all) => ({ ...all, [acct]: failed }))
  /** the unknown order whose Dismiss was pressed */
  const [asking, setAsking] = useState<string>()
  const sending = useRef(false)
  const offline = useOffline()
  const stop = useStop(again ? [again.review.id] : [])
  /** `sending` for the dialog; not `busy`, which another row's Recheck clears when it ends */
  const [submitting, setSubmitting] = useState(false)
  const noChanges = useNoChanges()
  const open = [...intents.values()]
    .filter((i) => i.accountNumber === account && (i.outcome === 'pending' || (i.outcome === 'unknown' && (!i.acknowledgedAt || i.cancelAgain))))
    .sort((a, b) => b.createdAt - a.createdAt)
  // The offer is withdrawn as soon as the server takes it back (the order changed, or a later recheck could not confirm it).
  const withdrawn = !!again && !intents.get(again.first)?.cancelAgain?.some((c) => c.orderId === again.orderId) && !sending.current
  useEffect(() => {
    if (!withdrawn) return
    setAgain(null)
    note(again.review.accountNumber, 'It is no longer confirmed what still works, so the other cancel was not sent. Recheck to see it.')
  }, [withdrawn])
  if (!open.length && !again && !err) return null
  const reviewAgain = async (first: OrderIntent, orderId?: string) => {
    if (busy) return
    setBusy(first.id)
    note(first.accountNumber)
    try {
      const review = await tasty.reviewCancelAgain(first.id, orderId)
      putIntent(review)
      if (review.outcome === 'reviewed') setAgain({ first: first.id, orderId, review })
      else note(first.accountNumber, review.error ?? `Cancel ${review.outcome}`)
    } catch (e) {
      note(first.accountNumber, cleanError(e))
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
      putIntent(await tasty.submitIntent({ intentId: again.review.id, accountNumber: again.review.accountNumber }, terms))
    } catch {
      // in the app's results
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
  const dismiss = (i: OrderIntent) => act(i.id, 'Dismiss', () => tasty.acknowledgeIntent(i.id, shownVersion(i), i.outcome))
  const asked = open.find((i) => i.id === asking && !i.acknowledgedAt && mayBeOut(i))
  return (
    <div className="inflight">
      {open.map((i) => (
        <div key={i.id} className={`inflight-row${i.outcome === 'unknown' ? ' warn-box' : ''}`} data-intent={i.id} title={`Account ${i.accountNumber} · ref ${i.externalIdentifier ?? i.id}${i.error ? `\n${i.error}` : ''}`}>
          <div className="inflight-what">
            <b>{i.gone ? 'No longer exists' : i.outcome === 'unknown' ? 'Outcome unknown' : 'Sending'}</b>
            <span>{noticeWords(i)}</span>
            {i.lastCheckAt && <span>{`checked ${fmtTimeET(i.lastCheckAt)}${i.lastCheckComplete === false ? ' (incomplete)' : ''}`}</span>}
            {i.outcome === 'unknown' && !i.gone && <span>it will not be sent again</span>}
            {i.cancelAgain && <span>{`${i.cancelAgain[0].orderId ? i.cancelAgain.map((c) => `#${c.orderId}`).join(', ') : i.targetComplexOrderId ? 'an order of the group is' : 'the order is'} still working`}</span>}
            {/* only what the line does not say already */}
            {i.outcome === 'unknown' && i.error && !/^(Outcome unknown|Its outcome is not known)/.test(i.error) && <span>{i.error}</span>}
          </div>
          {i.outcome === 'unknown' && (
            <div className="inflight-acts">
              {!i.gone && (
                <button className="small" disabled={busy === i.id} onClick={() => act(i.id, 'Recheck', () => tasty.recheckIntent(i.id))}>
                  Recheck
                </button>
              )}
              {!i.acknowledgedAt && (
                <button className="small ghost" disabled={busy === i.id} onClick={() => (mayBeOut(i) ? setAsking(i.id) : dismiss(i))}>
                  Dismiss
                </button>
              )}
              {i.cancelAgain?.map(({ orderId }) => (
                // stays enabled during its own review: a disabled button loses the focus the dialog gives back
                <ActButton key={orderId ?? ''} className="small danger" disabled={!!noChanges || (!!busy && busy !== i.id)} title={noChanges ?? (orderId ? 'Review a cancel of this order only' : 'Review another cancel of what is still working')} terms={intentTerms(i)} onAct={() => void reviewAgain(i, orderId)}>
                  {orderId ? `Cancel only #${orderId}…` : 'Cancel again…'}
                </ActButton>
              ))}
            </div>
          )}
          {actErrs[i.id] && <div className="down">{actErrs[i.id]}</div>}
        </div>
      ))}
      {err && (
        <div className="error-box">
          {err}
          <button className="small ghost" onClick={() => note(account ?? '')}>
            Dismiss
          </button>
        </div>
      )}
      {asked && (
        <AskDismiss
          terms={intentTerms(asked)}
          onConfirm={() => {
            setAsking(undefined)
            dismiss(asked)
          }}
          onCancel={() => setAsking(undefined)}
        >
          <b>{asked.accountNumber}</b> {noticeWords(asked)}
        </AskDismiss>
      )}
      {again && (
        <Confirm title="Send another cancel?" confirmLabel="Send another cancel" danger sending={submitting} offline={offline} onStop={stop} terms={intentTerms(again.review)} onConfirm={(terms) => void sendAgain(terms)} onCancel={() => setAgain(null)}>
          {again.review.summary.map((l, n) => (
            <p key={n}>{l}</p>
          ))}
          <p>{ENV_NAME[again.review.env] ?? again.review.env}</p>
        </Confirm>
      )}
    </div>
  )
}

/** Orders that a click on their news asks to see: in the view that has them all, the first in the middle of the list, lit for a moment. */
function useAskedFor(orders: Order[], account: string | undefined, works: (o: Order) => boolean, view: (filter: OrdersParams['filter']) => void, list: RefObject<HTMLDivElement | null>) {
  const panelId = useContext(PanelId)
  const asked = showOrdersBox.use()
  const [lit, setLit] = useState<string[]>([])
  useEffect(() => {
    if (asked?.panelId !== panelId || asked.accountNumber !== account) return
    showOrdersBox.set(null)
    const found = asked.orderIds.flatMap((id) => orders.find((o) => o.id === id) ?? [])
    if (!found.length) return
    view(found.every(works) ? 'working' : found.every((o) => orderStatus(o) === 'Filled') ? 'filled' : 'all')
    setLit(found.map(keyOf))
  }, [asked, account])
  useEffect(() => {
    if (!lit.length) return
    list.current?.querySelector(`tr[data-key="${CSS.escape(lit[0])}"]`)?.scrollIntoView({ block: 'center' })
    const t = setTimeout(() => setLit([]), 2500)
    return () => clearTimeout(t)
  }, [lit])
  return lit
}

export function Orders({ params, update }: PanelProps<OrdersParams>) {
  const { orders, accountNumber, selected } = useAccount()
  const account = accountNumber ?? selected
  const warning = orderListNotice(useStatus(), account)
  const filter = params.filter ?? 'working'
  const intents = useIntents()
  const { replacedBy, maybeReplacedText, works } = useMemo(() => replacements({ orders, intents: [...intents.values()] }), [orders, intents])
  /** what the cancel dialog asks about */
  const [asking, setAsking] = useState<CancelTarget[] | null>(null)
  const shown = orders.filter((o) => (filter === 'all' ? true : filter === 'working' ? works(o) : orderStatus(o) === 'Filled'))
  // The server lists the last changed first. Rows with buttons keep their place: none may move under a press.
  if (filter === 'working') shown.sort((a, b) => Number(b.id) - Number(a.id))
  const working = orders.filter((o) => works(o) && o.cancellable && o.status !== 'Cancel Requested')
  const noChanges = useNoChanges()

  // One request per bracket (its complex id), one per standalone order: never a sibling twice (main drops repeats).
  const all: CancelTarget[] = working.map((o) => ({ accountNumber: o.accountNumber, ...(o.complexOrderId ? { complexOrderId: o.complexOrderId } : { orderId: o.id }) }))
  const list = useRef<HTMLDivElement>(null)
  const lit = useAskedFor(orders, account, works, (f) => update({ filter: f }), list)
  useLayoutEffect(() => {
    const box = list.current
    if (!box) return
    arrange(box)
    const ro = new ResizeObserver(() => arrange(box))
    ro.observe(box)
    ro.observe(box.querySelector('th.fill')!)
    return () => ro.disconnect()
  }, [orders, filter, account])

  return (
    // The second click belongs to the first target, even if a dialog closed or a row moved under it.
    <div className="panel" onClickCapture={(e) => { if (e.detail > 1) e.stopPropagation() }}>
      <Toolbar>
        <LinkPicker value={params.link} onChange={(link) => update({ link })} />
        <Seg
          value={filter}
          onChange={(f) => update({ filter: f })}
          options={[
            { v: 'working', label: `Working (${orders.filter(works).length})` },
            { v: 'filled', label: 'Filled' },
            { v: 'all', label: 'All' }
          ]}
        />
        <span className="spacer" />
        <button className="danger" disabled={!working.length || !!noChanges} title={noChanges} onClick={() => setAsking(all)}>
          Cancel all
        </button>
      </Toolbar>
      <div className="notices">
        {warning && <div className="warn-box">{warning}</div>}
        <InFlight account={account} />
      </div>
      {asking && <CancelDialog targets={asking} onClose={() => setAsking(null)} />}
      {!shown.length ? (
        <Empty>No {filter === 'all' ? '' : filter} orders</Empty>
      ) : (
        <div className="scroll" ref={list}>
          <table className="grid orders" {...tableKeys}>
            <thead>
              <tr>
                <th>Time ET</th>
                <th>Order</th>
                <th>Type</th>
                <th className="num price">Price</th>
                <th>TIF</th>
                <th>Status</th>
                <th className="num fill">Fill</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {shown.map((o) => (
                <Row key={keyOf(o)} lit={lit.includes(keyOf(o))} o={o} replacedBy={replacedBy(o)} unsure={maybeReplacedText(o)} link={params.link} onCancel={setAsking} />
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}

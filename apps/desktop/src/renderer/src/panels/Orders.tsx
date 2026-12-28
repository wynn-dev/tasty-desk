import { Fragment, memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type RefObject } from 'react'
import { isDone, isUnconfirmed, orderStatus, orderStatusText, unconfirmedText, wholeOrder } from '@tasty-desk/core/orderStatus'
import { canChangeOrder, tickFor } from '@tasty-desk/core/orders'
import { contractOf, doubtText, orderListNotice, orderPrices, priceText, spreadEffect, withKnownEffect } from '@tasty-desk/core/orderWords'
import { replacedText, replacements } from '@tasty-desk/core/replaced'
import { commaRefused, parsePrice, plainText, USE_POINT } from '@tasty-desk/core/typed'
import { intentTerms } from '@shared/terms'
import { noticeWords } from '@shared/results'
import { underlyingSymbol } from '@shared/symbols'
import { shownVersion, type CancelTarget } from '@shared/cancels'
import type { LinkColor, Order, OrderIntent, OrderType, PriceEffect, TimeInForce } from '@shared/types'
import { alertItem, showItems, shownFor } from '../actions'
import { tasty } from '../api'
import { ActButton } from '../components/ActButton'
import { AskDismiss } from '../components/AskDismiss'
import { CancelDialog } from '../components/CancelDialog'
import { Confirm } from '../components/Confirm'
import { copyRowKey, menuPlace, useRowMenu } from '../components/ContextMenu'
import { cleanError, Empty, LinkPicker, PanelId, Seg, Toolbar } from '../components/common'
import { FindBox } from '../components/FindBox'
import { inUse, keepFocus, LATE, useHeldOrder } from '../components/heldOrder'
import { useKeepPlace } from '../components/keepPlace'
import { NumberField } from '../components/NumberField'
import { SortTh, sortRows, type Sort } from '../components/sort'
import { decimalsFor, fmtExact, fmtFill, fmtLeft, fmtQty, fmtTimeET } from '../format'
import { ENV_NAME, frozenPrice, mayBeOut } from '../orders'
import { linkTo, putIntent, showOrdersBox, useAccount, useIntents, useLacks, useLinked, useOffline, useDraft, useSettings, useStatus, useStop } from '../store/app'
import { useInstruments, useQuotesUp } from '../store/instruments'
import { getLiveQuote, useQuoteSubscriptions, useThrottledQuotes } from '../store/quotes'
import { averagesOf, cancelsFor, cancelWords, finder, keyOf, legSymbols, marketOf, NAMES, newestFirst, openQuestions, priceFrom, received, sortValue, type Average, type Market, type OrderColumn } from './orderList'
import { copyTableItems } from '../tableText'
import type { BaseParams, PanelProps } from './types'

export interface OrdersParams extends BaseParams {
  filter?: 'working' | 'filled' | 'all'
  sort?: Sort<OrderColumn>
}

/** What the linked panels show for an order: an option's underlying, and for a future the very contract, never just its product's front month. */
const shownOf = (o: Order) => underlyingSymbol(shownFor(wholeOrder(o).legs[0], o.underlying))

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
 * The mid goes first (`no-mid`): where that is enough, and where it would squeeze the orders' names.
 */
function arrange(box: HTMLElement) {
  const table = box.querySelector('table')!
  holdColumns(table, false)
  const { clientWidth: width, clientHeight: height } = box.closest('.panel')!
  // where the list is read, and the text of each review in it
  const read = [box, ...box.querySelectorAll('.says')].map((el) => [el, el.scrollTop] as const)
  const was = table.classList.contains('stacked')
  table.classList.remove('stacked', 'no-mid')
  const last = table.querySelector<HTMLElement>('th.fill')!
  const buttons = table.querySelector<HTMLElement>('th:last-child')!
  // from the painted edges: each rounded by itself, columns that only touch the buttons would count as under them
  const covered = () => last.getBoundingClientRect().right > buttons.getBoundingClientRect().left + 1
  // the names of the orders need its room more
  const squeezed = () => table.querySelector<HTMLElement>('th.order')!.clientWidth < 140
  const small = width <= 440 || (height <= 190 && width <= 640)
  if (!small && (covered() || squeezed())) table.classList.add('no-mid')
  const stacked = table.classList.toggle('stacked', small || covered())
  if (stacked) table.classList.remove('no-mid')
  for (const [el, top] of read) el.scrollTop = top
  // a review is never higher than the list
  const room = `${box.clientHeight}px`
  const resized = table.style.getPropertyValue('--room') !== room
  table.style.setProperty('--room', room)
  // rows of another height, or a lower list, would push an open change out of sight
  if (stacked !== was || resized) intoView(box.querySelector('.frozen-change-row'))
  if (inUse(box)) holdColumns(table, true)
}

/** While the list is in use its columns keep their widths: a longer status would break the names anew and move every row. */
function holdColumns(table: HTMLElement, on: boolean) {
  if (on === table.classList.contains('held') || (on && table.classList.contains('stacked'))) return
  const parts = [table, ...table.querySelectorAll('th')]
  const widths = parts.map((el) => el.getBoundingClientRect().width)
  parts.forEach((el, n) => (el.style.width = on ? `${widths[n]}px` : ''))
  table.classList.toggle('held', on)
}

/** Why this device can neither change nor cancel orders, when it cannot. */
export function useNoChanges(): string | undefined {
  const readOnly = !!useSettings()?.readOnly
  const noModify = useLacks('modify')
  const offline = useOffline()
  return readOnly ? 'Read-only mode' : noModify ? 'This device has no modify permission: Settings > Connection shows how to allow it' : offline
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
  const top = Math.max(box.getBoundingClientRect().top, ...[...box.querySelectorAll('th')].map((th) => th.getBoundingClientRect().bottom))
  box.scrollTop += Math.max(0, Math.min(order.bottom - row.getBoundingClientRect().top, order.top - top))
}

/** The market of an order as it is now, redrawn a few times a second at most. */
function useMarket(o: Order): Market | undefined {
  const symbols = legSymbols(o)
  const known = useInstruments(symbols)
  const streamed = symbols.flatMap((s) => known.get(s)?.streamerSymbol ?? [])
  useQuoteSubscriptions(streamed)
  useThrottledQuotes(streamed, 300)
  return useQuotesUp() ? marketOf(o, (s) => known.get(s), getLiveQuote) : undefined
}

/** The order's row that something is in, or under. */
function rowAt(el: Element) {
  const row = el.closest('tr')
  return (row?.matches('.frozen-change-row') ? row.previousElementSibling : row) as HTMLElement | null
}

/** " cr" where the order's own price has it too. */
const sideOf = (s: { effect?: PriceEffect }) => (s.effect ? spreadEffect(s.effect).toLowerCase() : '')

/** Without a comma in the thousands, as the order's own price beside it: that one is written as it is sent. */
function Mid({ o }: { o: Order }) {
  const market = useMarket(o)
  const mid = market?.mid
  return (
    <td className="num mid" title={mid ? undefined : 'No current quote'}>
      {mid ? `${mid.price.toFixed(decimalsFor(market.tick(mid.price)))}${sideOf(mid)}` : '—'}
    </td>
  )
}

/** The market beside the price being changed. A click fills the box and does nothing else. */
function MarketPrices({ o, disabled, onPrice }: { o: Order; disabled: boolean; onPrice: (price: number) => void }) {
  const market = useMarket(o)
  return (
    <span className="market-prices">
      {(['bid', 'mid', 'ask'] as const).map((which) => {
        const side = market?.[which]
        const price = market && priceFrom(o, side, market.tick)
        return (
          <button
            key={which}
            className="small ghost"
            disabled={disabled || price === undefined}
            title={price !== undefined ? `Put the ${which} in the box` : side ? `The ${which} is a ${side.effect?.toLowerCase()} now` : 'No current quote'}
            // the box keeps the focus, for the next key or Enter
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => price !== undefined && onPrice(price)}
          >
            {which === 'bid' ? 'Bid' : which === 'mid' ? 'Mid' : 'Ask'} <b>{price !== undefined ? priceText(price) : side ? `${fmtExact(side.price)}${sideOf(side)}` : '—'}</b>
          </button>
        )
      })}
    </span>
  )
}

/** The box of the price being changed. ↑ and ↓ step it by its contract's tick, a spread by its first leg's, as in the ticket: once that is known. */
function PriceBox({ o, ...box }: { o: Order } & Omit<ComponentProps<typeof NumberField>, 'tick' | 'onStep'>) {
  const [first] = legSymbols(o)
  const inst = useInstruments(first ? [first] : []).get(first)
  return <NumberField {...box} tick={inst && ((price) => tickFor(inst, price))} />
}

/**
 * `replacedBy`: the order in its place, while its own end is not reported yet; `unsure`: what to show while that is not known.
 * `gone`: it is no longer listed at all, and stays only until the pointer and the keyboard leave.
 * `linked`: it is of the symbol the link group shows; `current`: where the arrow keys are; `lit`: its news was clicked; `onOpen`: its price is being changed, or no longer; `onDropped`: it went with a change that was not sent.
 */
const Row = memo(function Row({ o, replacedBy, unsure, gone, link, mid, linked, current, lit, onCancel, onOpen, onDropped }: { o: Order; replacedBy?: string; unsure?: string; gone: boolean; link: LinkColor; mid: boolean; linked: boolean; current: boolean; lit: boolean; onCancel: (t: CancelTarget[]) => void; onOpen: (key: string, open: boolean) => void; onDropped: (o: Order) => void }) {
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
  const working = !gone && !isDone(o) && !replacedBy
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

  // The price box went, and with it the focus: Escape is still for this change, and Tab goes to its Send.
  const review = useCallback((el: HTMLDivElement | null) => void (document.activeElement === document.body && el?.focus({ preventScroll: true })), [])
  useLayoutEffect(() => void (editing || keepFocus()), [editing])

  const key = keyOf(o)
  const goingOut = busy && !!change
  useEffect(() => {
    if (!editing) return
    onOpen(key, true)
    return () => {
      onOpen(key, false)
      if (!goingOut) onDropped(o)
    }
  }, [editing, key, goingOut])

  useDraft(editing || !!change)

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

  const at = received(o)
  const cols = mid ? 9 : 8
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
        ...showItems(link, shownOf(o)),
        alertItem(o.legs.length === 1 && o.legs[0].symbol),
        'line',
        { label: 'Copy order number', act: () => tasty.copyText(o.id) },
        ...copyTableItems(row)
      ]
    }),
    `Order #${o.id} is no longer in this list.`
  )
  const cancels = working && o.cancellable
  const cancelsBracket = working && !!o.complexOrderId
  // A button that goes leaves its room, or a lower row would move the rows below it.
  const had = useRef({ cancel: false, bracket: false })
  useEffect(() => {
    had.current = { cancel: had.current.cancel || cancels, bracket: had.current.bracket || cancelsBracket }
  })
  return (
    <>
    <tr data-key={key} onContextMenu={onMenu} className={[!working && 'dim', linked && 'linked', current && 'current', lit && 'lit'].filter(Boolean).join(' ')} title={[o.rejectReason ?? err, doubtText(o)].filter(Boolean).join(' · ') || (at.whole ? `Received ${at.whole}` : undefined)}>
      <td className="muted" title={at.whole && `Received ${at.whole}`}>{at.short}</td>
      <td className="sym wrap">
        <span className="muted">#{o.id}</span>{' '}
        {link === 'none' ? (
          <Legs o={o} />
        ) : (
          <span key={`${link}:${shownOf(o)}`} className="link-symbol" title={`Show ${shownOf(o)} in linked panels`} onClick={() => linkTo(link, shownOf(o))}>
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
            <PriceBox
              o={o}
              className="inline-num"
              autoFocus
              aria-label={`New ${priceName}`}
              text={price}
              readOnly={busy}
              aria-busy={busy}
              from={isStop ? o.stopTrigger : o.price}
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
      {mid && <Mid o={shown} />}
      <td className="wrap">{o.timeInForce ?? 'Unknown'} {o.timeInForce === 'GTD' && <span className="whole">{o.gtcDate?.replace(/^\d\d(\d\d)-(\d\d)-(\d\d)$/, '$2/$3/$1') ?? '?'}</span>}</td>
      <td className={replacedBy || unsure || isUnconfirmed(o) || typeof o.status !== 'string' || !o.status ? 'status' : `status status-${o.status.replace(/\s/g, '-').toLowerCase()}`}>
        {replacedBy ? replacedText(o, replacedBy) : (unsure ?? orderStatusText(o))}
        {o.complexOrderTag ? <span className="muted"> · {o.complexOrderTag.split('::')[0]}</span> : null}
        {err && !(editing && !change) ? <span className="down"> · {err}</span> : null}
      </td>
      <td className="num">{fmtFill(shown)}</td>
      <td className="actions">
        {(cancels || had.current.cancel) && (
          <button className={`small danger${cancels ? '' : ' was'}`} disabled={!!noChanges} title={noChanges ?? `Cancel ${legText(o)}, ${prices.join(' / ')}${unconfirmedText(o)}`} onClick={cancelThis}>
            Cancel
          </button>
        )}
        {(cancelsBracket || had.current.bracket) && (
          <button className={`small${cancelsBracket ? '' : ' was'}`} disabled={!!noChanges} title={noChanges ?? 'Cancel the whole bracket'} onClick={cancelBracket}>
            Cancel bracket
          </button>
        )}
      </td>
    </tr>
    {editing && !change && (
      <tr className="frozen-change-row" ref={intoView}>
        <td colSpan={cols}>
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
            {/* after the buttons: a price that gets longer pushes what follows it */}
            <MarketPrices o={shown} disabled={busy} onPrice={(p) => (setPrice(priceText(p)), setErr(null))} />
          </div>
        </td>
      </tr>
    )}
    {editing && change && (
      // The exact change Send will send, visibly: price, account, environment, warnings (H13).
      <tr className="frozen-change-row under-review" ref={intoView}>
        <td colSpan={cols}>
          <div className="frozen-change" data-intent={change.id} ref={review} tabIndex={-1} onKeyDown={(e) => e.key === 'Escape' && !busy && discard()}>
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
    // a list whose tab just came up goes back to its place in this frame: after that
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => list.current?.querySelector(`tr[data-key="${CSS.escape(lit[0])}"]`)?.scrollIntoView({ block: 'center' }))
    })
    const t = setTimeout(() => setLit([]), 2500)
    return () => {
      cancelAnimationFrame(frame)
      clearTimeout(t)
    }
  }, [lit])
  return lit
}

const averageWords = (what: string, a: Average | undefined) => a && `${what} ${fmtQty(a.quantity)} at ${fmtExact(a.price)}`

/** What one symbol was bought and sold at on average, under the filled orders that say so. */
function Averages({ orders }: { orders: Order[] }) {
  const all = useMemo(() => averagesOf(orders), [orders])
  if (!all) return null
  const left = [all.spreads && `${all.spreads} spread${all.spreads === 1 ? '' : 's'}`, all.unknown && `${all.unknown} without a known fill price`].filter(Boolean).join(', ')
  return (
    <div className="averages" role="note" aria-label="Average fill prices">
      {all.each.map((c) => (
        <div key={c.symbol}>
          <b>{c.name}</b> {[averageWords('Bought', c.bought), averageWords('Sold', c.sold)].filter(Boolean).join(' · ')}
        </div>
      ))}
      {left && <div className="muted">Not counted: {left}</div>}
    </div>
  )
}

const HEADS: { by: OrderColumn; label: string; className?: string }[] = [
  { by: 'time', label: 'Time ET' },
  { by: 'order', label: 'Order', className: 'order' },
  { by: 'type', label: 'Type' },
  { by: 'price', label: 'Price', className: 'num price' },
  { by: 'mid', label: 'Mid', className: 'num mid' },
  { by: 'tif', label: 'TIF' },
  { by: 'status', label: 'Status' },
  { by: 'fill', label: 'Fill', className: 'num fill' }
]

/** The price each order sorts by in the Mid column, looked up only while it is sorted by that. */
function useMids(orders: Order[], on: boolean): (o: Order) => number | undefined {
  const symbols = on ? [...new Set(orders.flatMap(legSymbols))] : []
  const known = useInstruments(symbols)
  useThrottledQuotes(symbols.flatMap((s) => known.get(s)?.streamerSymbol ?? []), 2000)
  return (o) => marketOf(o, (s) => known.get(s), getLiveQuote)?.mid?.price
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
  /** the text in the find box: gone with the window */
  const [find, setFind] = useState('')
  /** the orders whose price is being changed */
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set())
  const onOpen = useCallback((key: string, is: boolean) => {
    if (is) setDropped([])
    setOpen((was) => new Set(is ? [...was, key] : [...was].filter((k) => k !== key)))
  }, [])
  const showing = useRef(account)
  useLayoutEffect(() => void (showing.current = account))
  /** price changes that went, unsent, because another account is shown: said until the next change is begun */
  const [dropped, setDropped] = useState<Order[]>([])
  const onDropped = useCallback((o: Order) => showing.current && o.accountNumber !== showing.current && setDropped((was) => [...was, o]), [])
  const list = useRef<HTMLDivElement>(null)
  // whatever is looked for may not be among them
  const lit = useAskedFor(
    orders,
    account,
    works,
    (filter) => {
      setFind('')
      update({ filter })
    },
    list
  )

  const inFilter = (o: Order) => (filter === 'all' ? true : filter === 'working' ? works(o) : orderStatus(o) === 'Filled')
  const listed = newestFirst(orders.filter(inFilter))
  const finding = !!find.trim()
  const finds = finding ? finder(find, listed) : () => true
  const found = listed.filter(finds)
  const undecided = openQuestions(intents.values())
  // What is on its way or not known stays on the list, whatever is looked for; what is being changed right here, also in every list.
  const shown = newestFirst(orders.filter((o) => open.has(keyOf(o)) || (inFilter(o) && (finds(o) || undecided(o, maybeReplacedText(o))))))

  const midShown = filter === 'working'
  // Only Working has a Mid column to sort by.
  const sort = params.sort?.by === 'mid' && !midShown ? undefined : params.sort
  const mids = useMids(shown, sort?.by === 'mid')
  const byKey = new Map(shown.map((o) => [keyOf(o), o]))
  /** what each row last showed: an order that is gone may not be known any more */
  const drawn = useRef<ReadonlyMap<string, Order>>(new Map())
  const view = JSON.stringify([account, filter, find.trim(), sort])
  const replaces = (key: string) => {
    const o = byKey.get(key)
    return o?.replacesOrderId && `${o.accountNumber}:${o.replacesOrderId}`
  }
  const { keys, used, late, watch } = useHeldOrder(list, sortRows(shown, sort, (o, by) => sortValue(o, by, mids)).map(keyOf), view, replaces)
  const listedNow = new Map(orders.map((o) => [keyOf(o), o]))
  const rows = new Map(keys.map((key) => [key, listedNow.get(key) ?? drawn.current.get(key)!]))
  useLayoutEffect(() => {
    drawn.current = rows
  })
  useKeepPlace(list, view, keys.length > 0)
  const notices = useRef<HTMLDivElement>(null)
  /** A list in use does not get the room of a notice that goes: scrolled to its end, that would move its rows. */
  const holdNotices = () => {
    const el = notices.current!
    const held = inUse(list.current) ? el.getBoundingClientRect().height : 0
    el.style.setProperty('--held', `${held}px`)
  }
  useLayoutEffect(holdNotices)

  const cancellable = (o: Order) => works(o) && o.cancellable && o.status !== 'Cancel Requested'
  const working = finding ? found.filter(cancellable) : orders.filter(cancellable)
  const noChanges = useNoChanges()
  // One request per bracket (its complex id), one per standalone order: never a sibling twice (main drops repeats).
  const all: CancelTarget[] = finding ? cancelsFor(working, orders.filter(works)) : working.map((o) => ({ accountNumber: o.accountNumber, ...(o.complexOrderId ? { complexOrderId: o.complexOrderId } : { orderId: o.id }) }))

  const linked = useLinked(params.link)
  const isLinked = (o: Order) => !!linked && (shownOf(o) === linked.symbol || o.underlying === linked.symbol || legSymbols(o).includes(linked.symbol))
  /** the row the arrow keys are on: the last one pressed or gone to */
  const [current, setCurrent] = useState<string>()
  // one in the place of the marked one, as after a change of its price, has its mark
  const next = current === undefined || rows.has(current) ? undefined : keys.find((key) => replaces(key) === current)
  if (next) setCurrent(next)
  /** the row a key is about: the one the focus is in, as on its Cancel, or else the marked one */
  const meant = (focus: Element) => focus.closest<HTMLTableRowElement>('tr[data-key]') ?? list.current!.querySelector<HTMLTableRowElement>('tr.current')
  /** ↑ and ↓ go to the row above or below, for its menu, and show its symbol in the linked panels. No key here cancels or sends. */
  const onKey = (e: React.KeyboardEvent) => {
    if ((e.target as Element).closest('input, .frozen-change-row')) return
    if (e.key === 'Escape' && find && !e.repeat) return setFind('')
    const on = meant(e.target as Element)
    if (copyRowKey(e, on)) return
    if ((e.key !== 'ArrowUp' && e.key !== 'ArrowDown') || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return
    if (!keys.length) return
    e.preventDefault()
    const down = e.key === 'ArrowDown'
    const from = keys.indexOf(on?.dataset.key ?? '')
    const at = from >= 0 ? from : keys.findIndex((k) => isLinked(rows.get(k)!))
    const to = at < 0 ? (down ? 0 : keys.length - 1) : Math.min(keys.length - 1, Math.max(0, at + (down ? 1 : -1)))
    const box = list.current!
    // off a button that Enter or Space would press
    box.focus({ preventScroll: true })
    setCurrent(keys[to])
    const row = box.querySelector(`[data-key="${CSS.escape(keys[to])}"]`)!
    row.scrollIntoView({ block: 'nearest' })
    // and clear of the column names
    const under = Math.max(0, ...[...box.querySelectorAll('th')].map((th) => th.getBoundingClientRect().bottom))
    box.scrollTop -= Math.max(0, under - row.getBoundingClientRect().top)
    const symbol = shownOf(rows.get(keys[to])!)
    if (params.link !== 'none' && symbol !== linked?.symbol) linkTo(params.link, symbol)
  }
  // The menu key is for the row the arrows are on, also from a heading: the list keeps the focus, as a row can go.
  useLayoutEffect(() => {
    const box = list.current
    if (!box) return
    const row = current === undefined ? null : box.querySelector(`[data-key="${CSS.escape(current)}"]`)
    for (const el of [box, ...box.querySelectorAll('th button')])
      menuPlace(el, row ?? el, () => {
        const r = row?.getBoundingClientRect()
        return r && { x: r.left + 12, y: r.bottom - 4 }
      })
  })

  useLayoutEffect(() => {
    const box = list.current
    if (!box) return
    if (!inUse(box) || !box.querySelector('table.held')) arrange(box)
  }, [orders, used])
  useLayoutEffect(() => {
    const box = list.current
    if (!box) return
    arrange(box)
    const ro = new ResizeObserver(() => arrange(box))
    ro.observe(box)
    ro.observe(box.querySelector('th.fill')!)
    return () => ro.disconnect()
  }, [filter, account, find, sort, open, keys.length > 0])

  return (
    // The second click belongs to the first target, even if a dialog closed or a row moved under it. A header's is its next order.
    <div className="panel" onClickCapture={(e) => e.detail > 1 && !(e.target as Element).closest('.sort') && e.stopPropagation()}>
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
        <FindBox text={find} onText={setFind} label="Find orders" found={found.length} of={listed.length} more={shown.length - found.length} moreWhy="Also shown: orders on their way, of an unknown outcome, or being changed. No search hides them." />
        <span className="spacer" />
        <button className="danger" disabled={!working.length || !!noChanges} title={noChanges} onClick={() => setAsking(all)}>
          {finding ? cancelWords(working) : 'Cancel all'}
        </button>
      </Toolbar>
      <div className="notices foot" ref={notices}>
        {warning && <div className="warn-box">{warning}</div>}
        {dropped.length > 0 && (
          <div className="inflight-row warn-box dropped-changes">
            <span>The account changed: {dropped.map((o) => `the price change of #${o.id} ${legText(o)} in ${o.accountNumber}`).join(' and ')} {dropped.length > 1 ? 'were' : 'was'} dropped, not sent.</span>
            <button className="small ghost" onClick={() => setDropped([])}>
              Dismiss
            </button>
          </div>
        )}
        <InFlight account={account} />
      </div>
      {asking && <CancelDialog targets={asking} onClose={() => setAsking(null)} />}
      {!keys.length ? (
        <Empty>{finding && listed.length ? `No ${filter === 'all' ? '' : `${filter} `}order matches “${find.trim()}”` : `No ${filter === 'all' ? '' : filter} orders`}</Empty>
      ) : (
        <div className="scroll orders-list" data-asking={asking?.length === 1 ? '' : undefined} ref={list} tabIndex={0} aria-label="Orders" onKeyDown={onKey} onMouseDown={(e) => setCurrent(rowAt(e.target as Element)?.dataset.key)} {...watch}>
          <table className="grid orders">
            <thead>
              <tr>
                {HEADS.filter((h) => h.by !== 'mid' || midShown).map((h) => (
                  <SortTh key={h.by} by={h.by} className={h.className} sort={sort} late={late && LATE} first={NAMES.includes(h.by) ? 'asc' : 'desc'} onSort={(sort) => update({ sort })}>
                    {h.label}
                  </SortTh>
                ))}
                <th />
              </tr>
            </thead>
            <tbody>
              {keys.map((key) => {
                const o = rows.get(key)!
                return <Row key={key} o={o} gone={!listedNow.has(key)} replacedBy={replacedBy(o)} unsure={listedNow.has(key) ? maybeReplacedText(o) : 'No longer listed'} link={params.link} mid={midShown} linked={isLinked(o)} current={key === current} lit={lit.includes(key)} onCancel={setAsking} onOpen={onOpen} onDropped={onDropped} />
              })}
            </tbody>
          </table>
        </div>
      )}
      {filter === 'filled' && <Averages orders={found} />}
    </div>
  )
}

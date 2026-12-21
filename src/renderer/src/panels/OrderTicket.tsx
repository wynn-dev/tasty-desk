import { useEffect, useMemo, useState } from 'react'
import { defaultPriceEffect, isBuy, netMid, quoteMid, resolveAction, roundToTick, tickFor } from '@shared/orders'
import { isOption, optionLabel } from '@shared/symbols'
import type {
  DryRunResult,
  Instrument,
  LegAction,
  OrderRequest,
  OrderType,
  PriceEffect,
  Quote,
  TimeInForce
} from '@shared/types'
import { tasty } from '../api'
import { cleanError, Empty, LinkPicker, Seg, SymbolInput, Toolbar } from '../components/common'
import { fmtMoney, fmtPrice } from '../format'
import { onStage, positionQty, setLinked, useAccount, useLinked, useSettings, useStatus } from '../store/app'
import { getQuote, useQuote, useThrottledQuotes } from '../store/quotes'
import type { PanelProps } from './types'

interface TicketLeg {
  instrument: Instrument
  side: 'buy' | 'sell'
  ratio: number
  /** user override of the computed action */
  action?: LegAction
}

const TIFS: TimeInForce[] = ['Day', 'GTC', 'GTD', 'Ext', 'GTC Ext', 'Ext Overnight', 'GTC Ext Overnight', 'IOC']
const TYPES: OrderType[] = ['Limit', 'Market', 'Stop', 'Stop Limit']

function legAction(l: TicketLeg, single: boolean): LegAction {
  return l.action ?? resolveAction(l.side, l.instrument.instrumentType, positionQty(l.instrument.symbol), single)
}

function LegRow({
  leg,
  single,
  onChange,
  onRemove
}: {
  leg: TicketLeg
  single: boolean
  onChange: (l: TicketLeg) => void
  onRemove?: () => void
}) {
  const q = useQuote(leg.instrument.streamerSymbol)
  const action = legAction(leg, single)
  const actions: LegAction[] =
    leg.instrument.instrumentType === 'Future' && single
      ? ['Buy', 'Sell']
      : ['Buy to Open', 'Buy to Close', 'Sell to Open', 'Sell to Close']
  return (
    <tr>
      <td>
        <select
          className={isBuy(action) ? 'buy' : 'sell'}
          value={action}
          onChange={(e) => {
            const a = e.target.value as LegAction
            onChange({ ...leg, action: a, side: isBuy(a) ? 'buy' : 'sell' })
          }}
        >
          {actions.map((a) => (
            <option key={a}>{a}</option>
          ))}
        </select>
      </td>
      {!single && (
        <td>
          <input className="inline-num" type="number" min={1} value={leg.ratio} onChange={(e) => onChange({ ...leg, ratio: Math.max(1, Number(e.target.value) || 1) })} />
        </td>
      )}
      <td className="sym" title={leg.instrument.symbol}>
        {isOption(leg.instrument.instrumentType) ? optionLabel(leg.instrument.symbol) : leg.instrument.symbol}
      </td>
      <td className="num muted">
        {fmtPrice(q?.bid)} × {fmtPrice(q?.ask)}
      </td>
      <td className="num muted">{q?.delta !== undefined ? `Δ ${q.delta.toFixed(2)}` : ''}</td>
      <td className="actions">{onRemove && <button className="icon" onClick={onRemove}>×</button>}</td>
    </tr>
  )
}

export function OrderTicket({ params, update, setTitle }: PanelProps) {
  const linked = useLinked(params.link)
  const settings = useSettings()
  const status = useStatus()
  const account = useAccount()
  const [legs, setLegs] = useState<TicketLeg[]>([])
  const [qty, setQty] = useState(1)
  const [orderType, setOrderType] = useState<OrderType>('Limit')
  const [tif, setTif] = useState<TimeInForce>('Day')
  const [gtcDate, setGtcDate] = useState('')
  const [price, setPrice] = useState('')
  const [stop, setStop] = useState('')
  const [effect, setEffect] = useState<PriceEffect | undefined>()
  const [bracket, setBracket] = useState(false)
  const [tp, setTp] = useState('')
  const [sl, setSl] = useState('')
  const [review, setReview] = useState<DryRunResult | null>(null)
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)

  const single = legs.length === 1
  const staged = legs[0]?.instrument
  // Panels like Positions/Watchlist stage bare instruments; fetch the full one
  // (tick table, multiplier) so prices snap to valid increments.
  const [full, setFull] = useState<Instrument | undefined>()
  const needsLookup = !!staged && !staged.tickSizes && !staged.tickSize
  useEffect(() => {
    if (!staged || !needsLookup) return
    let live = true
    tasty
      .resolve(staged.symbol)
      .then((i) => live && i.symbol === staged.symbol && setFull(i))
      .catch(() => {})
    return () => {
      live = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [staged?.symbol, needsLookup])
  const first: Instrument | undefined =
    staged && needsLookup && full?.symbol === staged.symbol
      ? { ...staged, tickSizes: full.tickSizes, tickSize: full.tickSize, multiplier: staged.multiplier ?? full.multiplier }
      : staged

  useEffect(() => setTitle(first ? `Ticket · ${first.symbol}${legs.length > 1 ? ` +${legs.length - 1}` : ''}` : 'Order Ticket'), [first?.symbol, legs.length, setTitle])

  // Follow the link group for single-instrument tickets.
  useEffect(() => {
    if (!linked || legs.length > 1) return
    if (legs[0]?.instrument.symbol === linked.symbol) return
    setLegs([{ instrument: linked, side: legs[0]?.side ?? 'buy', ratio: 1 }])
    setPrice('')
    setReview(null)
    setMsg(null)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [linked?.symbol])

  // Accept orders staged by other panels in the same link color.
  useEffect(
    () =>
      onStage((o) => {
        if (o.color !== params.link) return
        if (o.color === 'none' && !document.hasFocus()) return
        setReview(null)
        setMsg(null)
        setLegs((prev) => {
          if (o.replace) return o.legs.map((l) => ({ instrument: l.instrument, side: l.side, ratio: 1 }))
          const next = [...prev]
          for (const l of o.legs) {
            const i = next.findIndex((x) => x.instrument.symbol === l.instrument.symbol)
            if (i >= 0) next[i] = { ...next[i], side: l.side, action: undefined }
            else next.push({ instrument: l.instrument, side: l.side, ratio: 1 })
          }
          return next.slice(0, 4)
        })
        if (o.replace) {
          setQty(o.legs[0]?.ratio ?? 1)
          setPrice(o.price !== undefined ? String(o.price) : '')
          setEffect(undefined)
          setBracket(false)
        } else setPrice('')
      }),
    [params.link]
  )

  const legSyms = useMemo(() => legs.map((l) => l.instrument.streamerSymbol), [legs])
  useThrottledQuotes(legSyms, 150)
  const quotes: (Quote | undefined)[] = legs.map((l) => getQuote(l.instrument.streamerSymbol))
  const apiLegs = legs.map((l) => ({ action: legAction(l, single), quantity: l.ratio }))
  const mid = single ? quoteMid(quotes[0]) : netMid(apiLegs, quotes)
  // Tick tables are price-tiered (e.g. 0.05 below $3, 0.10 above), so look the
  // tick up at the price being quoted. Spreads use the first leg's table.
  const midTick = tickFor(first, mid ?? 0)
  const autoEffect = defaultPriceEffect(apiLegs, mid)
  const priceEffect = single ? autoEffect : effect ?? autoEffect
  const autoPrice = mid !== undefined ? roundToTick(Math.abs(mid), midTick) : undefined
  const limitPrice = price !== '' ? Number(price) : autoPrice
  const tick = tickFor(first, limitPrice ?? mid ?? 0)
  const tickDown = limitPrice !== undefined ? tickFor(first, Math.max(0, limitPrice - tick / 2) - 1e-9) : tick

  const nat = (side: 'bid' | 'ask') => {
    if (single) return quotes[0]?.[side]
    let n = 0
    for (let i = 0; i < legs.length; i++) {
      const buy = isBuy(apiLegs[i].action)
      const q = quotes[i]
      const v = side === 'ask' ? (buy ? q?.ask : q?.bid) : buy ? q?.bid : q?.ask
      if (v === undefined) return undefined
      n += (buy ? 1 : -1) * v * apiLegs[i].quantity
    }
    return Math.abs(n)
  }

  const request = (): OrderRequest => ({
    orderType,
    timeInForce: tif,
    gtcDate: tif === 'GTD' ? gtcDate : undefined,
    price: orderType === 'Limit' || orderType === 'Stop Limit' ? limitPrice : undefined,
    priceEffect: orderType === 'Limit' || orderType === 'Stop Limit' ? priceEffect : undefined,
    stopTrigger: orderType === 'Stop' || orderType === 'Stop Limit' ? Number(stop) : undefined,
    legs: legs.map((l) => ({
      instrumentType: l.instrument.instrumentType,
      symbol: l.instrument.symbol,
      quantity: l.ratio * qty,
      action: legAction(l, single)
    }))
  })
  const useBracket = bracket && single && orderType !== 'Market'
  const bracketReq = () => ({ entry: request(), takeProfit: tp ? Number(tp) : undefined, stopLoss: sl ? Number(sl) : undefined, exitTif: 'GTC' as TimeInForce })

  const doReview = async () => {
    if (!legs.length) return
    setBusy(true)
    setMsg(null)
    try {
      setReview(useBracket ? await tasty.dryRunBracket(bracketReq()) : await tasty.dryRun(request()))
    } catch (e) {
      setReview({ ok: false, errors: [{ code: 'client', message: cleanError(e) }], warnings: [] })
    } finally {
      setBusy(false)
    }
  }

  const doSend = async () => {
    setBusy(true)
    try {
      const res = useBracket ? await tasty.submitBracket(bracketReq()) : await tasty.submit(request())
      setMsg(res.ok ? { ok: true, text: `Sent${res.orderId ? ` #${res.orderId}` : ''}${res.verified ? ' (verified)' : ''}` } : { ok: false, text: res.error ?? 'Rejected' })
      if (res.ok) setReview(null)
    } catch (e) {
      setMsg({ ok: false, text: cleanError(e) })
    } finally {
      setBusy(false)
    }
  }

  const readOnly = !!settings?.readOnly
  const quickSend = settings && !settings.confirmOrders && status?.env !== 'production' && !readOnly
  const reviewThenSend = async () => {
    await doReview()
  }
  useEffect(() => {
    // one-click mode: send immediately after a clean dry-run
    if (quickSend && review?.ok && busy === false && !msg) void doSend()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [review])

  const flipSide = (side: 'buy' | 'sell') => {
    setLegs((ls) => ls.map((l, i) => (i === 0 ? { ...l, side, action: undefined } : l)))
    setReview(null)
  }

  const onKey = (e: React.KeyboardEvent) => {
    if (e.key !== 'Enter' || (e.target as HTMLElement).tagName === 'SELECT') return
    if ((e.target as HTMLElement).closest('.symbol-input')) return
    e.preventDefault()
    if (review?.ok && !readOnly) void doSend()
    else void reviewThenSend()
  }

  const posQty = first ? positionQty(first.symbol) : 0
  const est = limitPrice !== undefined && first ? limitPrice * qty * (legs[0].ratio || 1) * (first.multiplier ?? (isOption(first.instrumentType) ? 100 : 1)) : undefined

  return (
    <div className="panel ticket" onKeyDown={onKey}>
      <Toolbar>
        <LinkPicker value={params.link} onChange={(link) => update({ link })} />
        <SymbolInput
          initial={single ? first?.symbol ?? '' : ''}
          placeholder="Symbol"
          onResolve={(inst) => {
            if (params.link !== 'none') setLinked(params.link, inst)
            setLegs([{ instrument: inst, side: legs[0]?.side ?? 'buy', ratio: 1 }])
            setPrice('')
            setReview(null)
          }}
        />
        <span className="spacer" />
        <span className="muted">{account.selected}</span>
      </Toolbar>
      {!legs.length ? (
        <Empty>Pick a symbol, or click a bid/ask in an option chain with the same link color</Empty>
      ) : (
        <div className="ticket-body scroll">
          {single && (
            <div className="row">
              <div className="side-toggle">
                <button className={`buy ${first && legs[0].side === 'buy' ? 'on' : ''}`} onClick={() => flipSide('buy')}>
                  Buy
                </button>
                <button className={`sell ${first && legs[0].side === 'sell' ? 'on' : ''}`} onClick={() => flipSide('sell')}>
                  Sell
                </button>
              </div>
              {posQty !== 0 && (
                <span className="muted">
                  Position {posQty > 0 ? '+' : ''}
                  {posQty}
                </span>
              )}
            </div>
          )}
          <table className="grid legs">
            <tbody>
              {legs.map((l, i) => (
                <LegRow
                  key={l.instrument.symbol}
                  leg={l}
                  single={single}
                  onChange={(nl) => {
                    setLegs((ls) => ls.map((x, j) => (j === i ? nl : x)))
                    setReview(null)
                  }}
                  onRemove={legs.length > 1 ? () => setLegs((ls) => ls.filter((_, j) => j !== i)) : undefined}
                />
              ))}
            </tbody>
          </table>

          <div className="form">
            <label>
              Qty
              <input type="number" min={1} value={qty} onChange={(e) => (setQty(Math.max(0, Number(e.target.value) || 0)), setReview(null))} />
            </label>
            <label>
              Type
              <select value={orderType} onChange={(e) => (setOrderType(e.target.value as OrderType), setReview(null))}>
                {TYPES.filter((t) => single || t === 'Limit').map((t) => (
                  <option key={t}>{t}</option>
                ))}
              </select>
            </label>
            <label>
              TIF
              <select value={tif} onChange={(e) => (setTif(e.target.value as TimeInForce), setReview(null))}>
                {TIFS.map((t) => (
                  <option key={t}>{t}</option>
                ))}
              </select>
            </label>
            {tif === 'GTD' && (
              <label>
                Until
                <input type="date" value={gtcDate} onChange={(e) => setGtcDate(e.target.value)} />
              </label>
            )}
            {(orderType === 'Stop' || orderType === 'Stop Limit') && (
              <label>
                Stop
                <input className="num" value={stop} onChange={(e) => (setStop(e.target.value), setReview(null))} placeholder="trigger" />
              </label>
            )}
            {(orderType === 'Limit' || orderType === 'Stop Limit') && (
              <label className="price">
                Limit {!single && <span className="muted">(net)</span>}
                <div className="price-row">
                  <input
                    className="num"
                    value={price}
                    placeholder={autoPrice !== undefined ? String(autoPrice) : 'price'}
                    onChange={(e) => (setPrice(e.target.value), setReview(null))}
                  />
                  <button className="small" onClick={() => setPrice(String(nat('bid') ?? ''))}>
                    Bid
                  </button>
                  <button className="small" onClick={() => setPrice(autoPrice !== undefined ? String(autoPrice) : '')}>
                    Mid
                  </button>
                  <button className="small" onClick={() => setPrice(String(nat('ask') ?? ''))}>
                    Ask
                  </button>
                  <button className="small" title="Down one tick" onClick={() => setPrice(String(roundToTick((limitPrice ?? 0) - tickDown, tickDown)))}>
                    −
                  </button>
                  <button className="small" title="Up one tick" onClick={() => setPrice(String(roundToTick((limitPrice ?? 0) + tick, tick)))}>
                    +
                  </button>
                </div>
              </label>
            )}
            {!single && (
              <label>
                Effect
                <Seg
                  value={priceEffect}
                  onChange={(v) => setEffect(v)}
                  options={[
                    { v: 'Debit', label: 'Debit' },
                    { v: 'Credit', label: 'Credit' }
                  ]}
                />
              </label>
            )}
          </div>

          {single && orderType !== 'Market' && (
            <div className="bracket">
              <label className="check">
                <input type="checkbox" checked={bracket} onChange={(e) => (setBracket(e.target.checked), setReview(null))} /> Bracket (OTOCO)
              </label>
              {bracket && (
                <>
                  <label>
                    Take profit
                    <input className="num" value={tp} onChange={(e) => (setTp(e.target.value), setReview(null))} />
                  </label>
                  <label>
                    Stop loss
                    <input className="num" value={sl} onChange={(e) => (setSl(e.target.value), setReview(null))} />
                  </label>
                </>
              )}
            </div>
          )}

          <div className="summary muted">
            {orderType !== 'Market' && limitPrice !== undefined && (
              <>
                {priceEffect} {fmtPrice(limitPrice)} {est !== undefined && single ? `≈ ${fmtMoney(est)}` : ''}
              </>
            )}
          </div>

          {review && (
            <div className={`review ${review.ok ? 'ok' : 'bad'}`}>
              {review.errors.map((e, i) => (
                <div key={i} className="down">
                  ✕ {e.message}
                </div>
              ))}
              {review.warnings.map((w, i) => (
                <div key={i} className="warn">
                  ⚠ {w.message}
                </div>
              ))}
              {review.ok && (
                <div className="kv-inline">
                  <span>BP effect {fmtMoney(review.buyingPowerChange)}</span>
                  {review.newBuyingPower !== undefined && <span>New BP {fmtMoney(review.newBuyingPower)}</span>}
                  {review.fees !== undefined && <span>Fees {fmtMoney(review.fees)}</span>}
                </div>
              )}
            </div>
          )}
          {msg && <div className={msg.ok ? 'ok-box' : 'error-box'}>{msg.text}</div>}

          <div className="ticket-actions">
            {readOnly ? (
              <>
                <span className="warn">Read-only: review only</span>
                <button className="primary" disabled={busy || qty <= 0} onClick={() => void doReview()}>
                  {busy ? 'Checking…' : 'Review'}
                </button>
              </>
            ) : review?.ok && !quickSend ? (
              <>
                <button onClick={() => setReview(null)}>Edit</button>
                <button className={`primary ${legs[0].side === 'sell' && single ? 'sell' : 'buy'}`} disabled={busy} onClick={() => void doSend()}>
                  {busy ? 'Sending…' : `Send ${status?.env === 'production' ? '(LIVE)' : ''}`}
                </button>
              </>
            ) : (
              <button className="primary" disabled={busy || qty <= 0} onClick={() => void reviewThenSend()}>
                {busy ? 'Checking…' : quickSend ? 'Send' : 'Review'}
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  )
}

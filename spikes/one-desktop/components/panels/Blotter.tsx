import { memo, useEffect, useState } from 'react'
import { clock, dir, px, signed } from '../../lib/format'
import { useFlash, useQuote, useSubscriptions } from '../../lib/hooks'
import { chainFor, timeAndSales, underlyings, type Print } from '../../lib/market'

// ---------------------------------------------------------------- time & sales

export function TimeSales({ symbol }: { symbol: string }) {
  const [prints, setPrints] = useState<readonly Print[]>([])
  useSubscriptions([symbol])
  useEffect(() => {
    let sub: ReturnType<typeof timeAndSales> | null = null
    sub = timeAndSales(symbol, () => setPrints(sub!.prints.slice(0, 80)))
    setPrints(sub.prints.slice(0, 80))
    return () => sub!.release()
  }, [symbol])
  return (
    <div className="panel-body">
      <div className="toolbar">
        <span className="link-chip" />
        <input className="sym-input" defaultValue={symbol} />
      </div>
      <div className="thead">
        <span className="c" style={{ textAlign: 'left', flex: 1.4 }}>Time</span>
        <span className="c">Price</span>
        <span className="c">Size</span>
        <span className="c" style={{ flex: 0.6 }}>Side</span>
      </div>
      <div className="list-fill" style={{ overflow: 'hidden' }}>
        {prints.map((p) => (
          <PrintRow key={p.id} p={p} />
        ))}
      </div>
    </div>
  )
}

const PrintRow = memo(function PrintRow({ p }: { p: Print }) {
  const cls = p.side > 0 ? 'up' : p.side < 0 ? 'down' : 'muted'
  const big = p.size >= 200
  return (
    <div className="row">
      <span className="c muted" style={{ textAlign: 'left', flex: 1.4 }}>{clock(p.time)}</span>
      <span className={`c c-num ${cls}`}>{p.price.toFixed(2)}</span>
      <span className={`c c-num ${big ? '' : 'muted'}`} style={big ? { fontWeight: 600 } : undefined}>{p.size}</span>
      <span className={`c ${cls}`} style={{ flex: 0.6 }}>{p.side > 0 ? 'B' : p.side < 0 ? 'S' : '·'}</span>
    </div>
  )
})

// ---------------------------------------------------------------- positions

interface Position {
  sym: string
  label: string
  qty: number
  avg: number
  mult: number
}
function positions(): Position[] {
  const spy = chainFor('SPY').rows
  const qqq = chainFor('QQQ').rows
  return [
    { sym: 'SPY', label: 'SPY', qty: -50, avg: 690, mult: 1 },
    { sym: 'QQQ', label: 'QQQ', qty: 100, avg: 612.4, mult: 1 },
    { sym: 'AAPL', label: 'AAPL', qty: 100, avg: 265, mult: 1 },
    { sym: 'NVDA', label: 'NVDA', qty: 200, avg: 176.5, mult: 1 },
    { sym: spy[34]!.call, label: `SPY 12/31 ${spy[34]!.strike}C`, qty: 4, avg: 6.1, mult: 100 },
    { sym: qqq[24]!.put, label: `QQQ 12/31 ${qqq[24]!.strike}P`, qty: -3, avg: 2.35, mult: 100 }
  ]
}

const PosRow = memo(function PosRow({ p }: { p: Position }) {
  const q = useQuote(p.sym)
  const mark = q ? (q.bid + q.ask) / 2 : p.avg
  const markRef = useFlash<HTMLSpanElement>(mark, 'c c-num')
  const pl = (mark - p.avg) * p.qty * p.mult
  return (
    <div className="row">
      <span className="c c-sym" style={{ flex: 2 }}>{p.label}</span>
      <span className={`c c-num ${dir(p.qty)}`}>{p.qty}</span>
      <span className="c c-num">{p.avg.toFixed(2)}</span>
      <span ref={markRef} className="c c-num">
        {mark.toFixed(2)}
      </span>
      <span className={`c c-num ${dir(pl)}`} style={{ flex: 1.3 }}>{signed(pl)}</span>
      <span className="c muted col-wide" style={{ flex: 0.8, fontSize: 10 }}>CLOSE</span>
    </div>
  )
})

export function Positions() {
  const [rows] = useState(positions)
  useSubscriptions(rows.map((r) => r.sym))
  return (
    <div className="panel-body narrowable">
      <div className="toolbar">
        <span className="link-chip" />
        <span className="muted">{rows.length} positions</span>
      </div>
      <div className="thead">
        <span className="c c-sym" style={{ flex: 2 }}>Symbol</span>
        <span className="c">Qty</span>
        <span className="c">Avg</span>
        <span className="c">Mark</span>
        <span className="c" style={{ flex: 1.3 }}>Open P/L</span>
        <span className="c col-wide" style={{ flex: 0.8 }} />
      </div>
      {rows.map((p) => (
        <PosRow key={p.sym} p={p} />
      ))}
    </div>
  )
}

// ---------------------------------------------------------------- orders

interface Order {
  id: string
  sym: string
  side: 'BUY' | 'SELL'
  qty: number
  type: string
  limit: number
  status: string
}
const ORDERS: Order[] = [
  { id: 'o1', sym: 'QQQ', side: 'BUY', qty: 100, type: 'LMT', limit: 600, status: 'Working' },
  { id: 'o2', sym: 'SPY', side: 'SELL', qty: 50, type: 'LMT', limit: 705, status: 'Working' },
  { id: 'o3', sym: 'AAPL', side: 'SELL', qty: 100, type: 'STP', limit: 255, status: 'Working' },
  { id: 'o4', sym: 'NVDA', side: 'BUY', qty: 200, type: 'LMT', limit: 170, status: 'Working' },
  { id: 'o5', sym: 'TSLA', side: 'BUY', qty: 10, type: 'LMT', limit: 440, status: 'Filled' },
  { id: 'o6', sym: 'MSFT', side: 'SELL', qty: 20, type: 'LMT', limit: 520, status: 'Cancelled' }
]

const OrderRow = memo(function OrderRow({ o }: { o: Order }) {
  const q = useQuote(o.sym)
  const away = q ? ((o.limit - q.last) / q.last) * 100 : 0
  return (
    <div className="row">
      <span className="c c-sym">{o.sym}</span>
      <span className={`c ${o.side === 'BUY' ? 'up' : 'down'}`}>{o.side}</span>
      <span className="c c-num">{o.qty}</span>
      <span className="c muted">{o.type}</span>
      <span className="c c-num">{o.limit.toFixed(2)}</span>
      <span className="c c-num muted">{o.status === 'Working' ? `${away.toFixed(2)}%` : ''}</span>
      <span className="c muted" style={{ flex: 1.2 }}>{o.status}</span>
    </div>
  )
})

export function Orders() {
  useSubscriptions(ORDERS.map((o) => o.sym))
  return (
    <div className="panel-body">
      <div className="toolbar">
        <span className="link-chip" />
        <span className="muted">{ORDERS.filter((o) => o.status === 'Working').length} working</span>
      </div>
      <div className="thead">
        <span className="c c-sym">Symbol</span>
        <span className="c">Side</span>
        <span className="c">Qty</span>
        <span className="c">Type</span>
        <span className="c">Limit</span>
        <span className="c">Away</span>
        <span className="c" style={{ flex: 1.2 }}>Status</span>
      </div>
      {ORDERS.map((o) => (
        <OrderRow key={o.id} o={o} />
      ))}
    </div>
  )
}

// ---------------------------------------------------------------- ticket (static form, live quote)

export function Ticket({ symbol, inputRef }: { symbol: string; inputRef?: { current: HTMLInputElement | null } }) {
  useSubscriptions([symbol])
  const q = useQuote(symbol)
  const chg = q ? q.last - q.prevClose : 0
  const [qty, setQty] = useState('1')
  const [limit, setLimit] = useState('')
  const lim = limit || (q ? q.bid.toFixed(2) : '')
  return (
    <div className="panel-body">
      <div className="toolbar">
        <span className="link-chip" />
        <input ref={inputRef} className="sym-input" defaultValue={symbol} />
        <span className="spacer" />
        <span className="muted" style={{ fontSize: 10.5 }}>5WT00001</span>
      </div>
      <div className="ticket">
        <div className="ticket-quote">
          <div className="tq">
            <div className="tq-v" style={{ fontSize: 13 }}>{symbol}</div>
            <div className="muted" style={{ fontSize: 10.5 }}>{underlyings.get(symbol)?.name ?? ''}</div>
          </div>
          <div className="tq">
            <div className="tq-k">Bid</div>
            <div className="tq-v">{px(q?.bid)}</div>
          </div>
          <div className="tq">
            <div className="tq-k">Ask</div>
            <div className="tq-v">{px(q?.ask)}</div>
          </div>
          <div className="tq" style={{ borderRight: 0 }}>
            <div className="tq-k">Last</div>
            <div className="tq-v">{px(q?.last)}</div>
            <div className={dir(chg)} style={{ fontSize: 10.5 }}>{signed(chg)}</div>
          </div>
        </div>
        <div className="side">
          <span className="side-b side-buy">BUY</span>
          <span className="side-b">SELL</span>
        </div>
        <div className="fields">
          <label>
            <div className="field-k">Quantity</div>
            <input className="field-in" value={qty} onChange={(e) => setQty(e.target.value)} />
          </label>
          <label>
            <div className="field-k">Limit price</div>
            <input className="field-in" value={lim} onChange={(e) => setLimit(e.target.value)} />
          </label>
          <label>
            <div className="field-k">Order type</div>
            <input className="field-in" style={{ textAlign: 'left' }} defaultValue="Limit" />
          </label>
          <label>
            <div className="field-k">Time in force</div>
            <input className="field-in" style={{ textAlign: 'left' }} defaultValue="Day" />
          </label>
        </div>
        <div className="est">
          <span>Est. cost</span>
          <span style={{ color: 'var(--text)' }}>${(Number(qty) * Number(lim) || 0).toFixed(2)}</span>
        </div>
        <button type="button" className="review">
          REVIEW
          <span className="review-sub">
            BUY {qty} {symbol} · LMT {lim} · DAY
          </span>
        </button>
      </div>
    </div>
  )
}

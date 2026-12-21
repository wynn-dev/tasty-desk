import { memo, useMemo } from 'react'
import { isOption, optionLabel } from '@shared/symbols'
import { quoteMid } from '@shared/orders'
import type { Position, Quote } from '@shared/types'
import { tasty } from '../api'
import { Empty, LinkPicker, PriceCell, Toolbar } from '../components/common'
import { fmtMoney, fmtQty, fmtSigned, signClass } from '../format'
import { setLinked, useAccount, useFreshness } from '../store/app'
import { getQuote, useQuote, useQuoteSubscriptions, useThrottledQuotes } from '../store/quotes'
import type { PanelProps } from './types'

export function markOf(p: Position, q: Quote | undefined): number | undefined {
  return quoteMid(q) ?? (p.closePrice || undefined)
}

const today = () => new Date().toISOString().slice(0, 10)

export function pnl(p: Position, q: Quote | undefined) {
  const mark = markOf(p, q)
  if (mark === undefined) return { mark, open: undefined, day: undefined, value: undefined }
  const open = (mark - p.averageOpenPrice) * p.quantity * p.multiplier
  const openedToday = p.createdAt?.slice(0, 10) === today()
  const ref = openedToday || !p.closePrice ? p.averageOpenPrice : p.closePrice
  const day = (mark - ref) * p.quantity * p.multiplier + p.realizedDayGain
  return { mark, open, day, value: mark * p.quantity * p.multiplier }
}

const Row = memo(function Row({ p, onClose, onSelect, live }: { p: Position; onClose: (p: Position) => void; onSelect: (p: Position) => void; live: boolean }) {
  const q = useQuote(p.streamerSymbol)
  const { mark, open, day } = pnl(p, q)
  const delta = isOption(p.instrumentType)
    ? q?.delta !== undefined
      ? q.delta * p.quantity * p.multiplier
      : undefined
    : p.instrumentType === 'Future'
      ? p.quantity * p.multiplier
      : p.quantity
  return (
    <tr onClick={() => onSelect(p)}>
      <td className="sym" title={p.symbol}>
        {isOption(p.instrumentType) ? optionLabel(p.symbol) : p.symbol}
      </td>
      <td className={`num ${p.quantity < 0 ? 'down' : 'up'}`}>{fmtQty(p.quantity)}</td>
      <td className="num">{p.averageOpenPrice.toFixed(2)}</td>
      <PriceCell value={mark} />
      <td className={`num ${signClass(day)}`}>{fmtSigned(day)}</td>
      <td className={`num ${signClass(open)}`}>{fmtSigned(open)}</td>
      <td className="num muted">{delta !== undefined ? delta.toFixed(0) : '—'}</td>
      <td className="actions">
        <button
          className="small row-action"
          disabled={!live}
          title={live ? 'Stage a closing order in the linked ticket' : 'Waiting for live account data: a cached position cannot be closed from here'}
          onClick={(e) => {
            e.stopPropagation()
            onClose(p)
          }}
        >
          Close
        </button>
      </td>
    </tr>
  )
})

function Totals({ positions }: { positions: Position[] }) {
  const syms = useMemo(() => positions.map((p) => p.streamerSymbol ?? ''), [positions])
  useThrottledQuotes(syms, 300)
  let day = 0
  let open = 0
  for (const p of positions) {
    const r = pnl(p, getQuote(p.streamerSymbol))
    day += r.day ?? 0
    open += r.open ?? 0
  }
  return (
    <span className="totals">
      Day <b className={signClass(day)}>{fmtMoney(day)}</b> · Open <b className={signClass(open)}>{fmtMoney(open)}</b>
    </span>
  )
}

export function Positions({ params, update }: PanelProps) {
  const { positions } = useAccount()
  // Cached (startup) positions are display only: no order is derived from them (H3).
  const live = useFreshness().live
  const groups = useMemo(() => {
    const m = new Map<string, Position[]>()
    for (const p of positions) {
      const k = p.underlying || p.symbol
      if (!m.has(k)) m.set(k, [])
      m.get(k)!.push(p)
    }
    return [...m.entries()].sort((a, b) => a[0].localeCompare(b[0]))
  }, [positions])
  useQuoteSubscriptions(positions.map((p) => p.streamerSymbol ?? ''))

  const select = (p: Position) =>
    void tasty
      .resolve(p.underlying)
      .then((u) => setLinked(params.link, u))
      .catch(() => {})

  const close = (p: Position) => {
    if (!live) return
    const instrument = { symbol: p.symbol, instrumentType: p.instrumentType, streamerSymbol: p.streamerSymbol ?? p.symbol }
    tasty.stage({
      color: params.link,
      replace: true,
      legs: [{ instrument, side: p.quantity > 0 ? 'sell' : 'buy', ratio: Math.abs(p.quantity) }],
      source: { kind: 'close', positionKey: p.key, quantity: p.quantity }
    })
  }

  return (
    <div className="panel">
      <Toolbar>
        <LinkPicker value={params.link} onChange={(link) => update({ link })} />
        <span className="muted">{positions.length} positions</span>
        <span className="spacer" />
        <Totals positions={positions} />
      </Toolbar>
      {!positions.length ? (
        <Empty>No open positions</Empty>
      ) : (
        <div className="scroll">
          <table className="grid">
            <thead>
              <tr>
                <th>Symbol</th>
                <th className="num">Qty</th>
                <th className="num">Avg</th>
                <th className="num">Mark</th>
                <th className="num">Day P/L</th>
                <th className="num">Open P/L</th>
                <th className="num" title="Share-equivalent delta">Δ</th>
                <th />
              </tr>
            </thead>
            {groups.map(([u, ps]) => (
              <tbody key={u}>
                {ps.length > 1 && (
                  <tr className="group-row">
                    <td colSpan={8}>{u}</td>
                  </tr>
                )}
                {ps.map((p) => (
                  <Row key={p.key} p={p} onClose={close} onSelect={select} live={live} />
                ))}
              </tbody>
            ))}
          </table>
        </div>
      )}
    </div>
  )
}

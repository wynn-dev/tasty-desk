import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { isOption, nameOf } from '@shared/symbols'
import { quoteMid } from '@shared/orders'
import type { Position, Quote } from '@shared/types'
import { ActButton } from '../components/ActButton'
import { Empty, flashCell, LinkPicker, Toolbar } from '../components/common'
import { fmtMoney, fmtPrice, fmtQty, fmtSigned, priceDecimals, signClass } from '../format'
import { linkTo, stageOrder, useAccount, useFreshness } from '../store/app'
import { getQuote, subscribeQuote, useQuoteSubscriptions, useThrottledQuotes } from '../store/quotes'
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

function setCellText(td: HTMLTableCellElement, text: string) {
  const n = td.firstChild
  if (n && n.nodeType === 3) (n as Text).data = text
  else td.textContent = text
}

const Row = memo(function Row({ p, onClose, onSelect, live }: { p: Position; onClose: (p: Position) => void; onSelect: (p: Position) => void; live: boolean }) {
  const markRef = useRef<HTMLTableCellElement>(null)
  const dayRef = useRef<HTMLTableCellElement>(null)
  const openRef = useRef<HTMLTableCellElement>(null)
  const dltRef = useRef<HTMLTableCellElement>(null)

  useLayoutEffect(() => {
    let prevMark: number | undefined
    let prevMarkTxt = ''
    let prevDayTxt = ''
    let prevDayCls = ''
    let prevOpenTxt = ''
    let prevOpenCls = ''
    let prevDltTxt = ''
    let seeded = false
    const opt = isOption(p.instrumentType)
    const decimals = priceDecimals(p.averageOpenPrice)

    const apply = (q: Quote | undefined) => {
      const { mark, open, day } = pnl(p, q)
      const delta = opt
        ? q?.delta !== undefined
          ? q.delta * p.quantity * p.multiplier
          : undefined
        : p.instrumentType === 'Future'
          ? p.quantity * p.multiplier
          : p.quantity

      const markEl = markRef.current
      if (markEl) {
        const t = fmtPrice(mark, decimals)
        if (t !== prevMarkTxt) {
          prevMarkTxt = t
          setCellText(markEl, t)
        }
        if (seeded && prevMark !== undefined && mark !== undefined && mark !== prevMark) flashCell(markEl, mark > prevMark ? 1 : -1)
        prevMark = mark
      }

      const dayEl = dayRef.current
      if (dayEl) {
        const t = fmtSigned(day)
        if (t !== prevDayTxt) {
          prevDayTxt = t
          setCellText(dayEl, t)
        }
        const cls = signClass(day)
        if (cls !== prevDayCls) {
          prevDayCls = cls
          dayEl.className = cls ? `num ${cls}` : 'num'
        }
      }

      const openEl = openRef.current
      if (openEl) {
        const t = fmtSigned(open)
        if (t !== prevOpenTxt) {
          prevOpenTxt = t
          setCellText(openEl, t)
        }
        const cls = signClass(open)
        if (cls !== prevOpenCls) {
          prevOpenCls = cls
          openEl.className = cls ? `num ${cls}` : 'num'
        }
      }

      const dltEl = dltRef.current
      if (dltEl) {
        const t = delta !== undefined ? delta.toFixed(0) : '—'
        if (t !== prevDltTxt) {
          prevDltTxt = t
          setCellText(dltEl, t)
        }
      }
      seeded = true
    }

    apply(getQuote(p.streamerSymbol))
    return p.streamerSymbol ? subscribeQuote(p.streamerSymbol, apply) : undefined
  }, [p])

  return (
    // A press crossing from Close into another cell clicks their common ancestor (the row).
    <tr onClick={(e) => (e.target as Element).closest('td:not(.actions)') && onSelect(p)}>
      <td className="sym" title={p.symbol}>
        {nameOf(p.symbol, p.instrumentType)}
      </td>
      <td className={`num ${p.quantity < 0 ? 'down' : 'up'}`}>{fmtQty(p.quantity)}</td>
      <td className="num">{fmtPrice(p.averageOpenPrice, priceDecimals(p.averageOpenPrice))}</td>
      <td ref={markRef} className="num">—</td>
      <td ref={dayRef} className="num">—</td>
      <td ref={openRef} className="num">—</td>
      <td ref={dltRef} className="num muted">—</td>
      <td className="actions">
        <ActButton
          className="small row-action"
          disabled={!live}
          title={live ? 'Stage a closing order in the linked ticket' : 'Waiting for live account data: a cached position cannot be closed from here'}
          terms={`${p.quantity} ${nameOf(p.symbol, p.instrumentType)} · ${p.accountNumber}`}
          onAct={() => onClose(p)}
        >
          Close
        </ActButton>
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

  const select = (p: Position) => linkTo(params.link, p.underlying)

  /** the last Close found no ticket to go to */
  const [noTicket, setNoTicket] = useState(false)
  useEffect(() => setNoTicket(false), [params.link])

  const close = (p: Position) => {
    if (!live) return
    const instrument = { symbol: p.symbol, instrumentType: p.instrumentType, streamerSymbol: p.streamerSymbol ?? p.symbol }
    stageOrder(
      {
        color: params.link,
        replace: true,
        legs: [{ instrument, side: p.quantity > 0 ? 'sell' : 'buy', ratio: Math.abs(p.quantity) }],
        source: { kind: 'close', positionKey: p.key, quantity: p.quantity }
      },
      (taken) => setNoTicket(!taken)
    )
  }

  return (
    <div className="panel">
      <Toolbar>
        <LinkPicker value={params.link} onChange={(link) => update({ link })} />
        <span className="muted">{positions.length} position{positions.length === 1 ? '' : 's'}</span>
        <span className="spacer" />
        <Totals positions={positions} />
      </Toolbar>
      {noTicket && (
        <div className="notices">
          <div className="warn-box">
            Nothing was staged. No open ticket shares this panel's link: show one with the same link, then click Close again.{' '}
            <button className="small ghost" onClick={() => setNoTicket(false)}>
              Dismiss
            </button>
          </div>
        </div>
      )}
      {!positions.length ? (
        <Empty>No open positions</Empty>
      ) : (
        <div className="scroll">
          <table className="grid positions">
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
                  <Row key={`${params.link}:${p.accountNumber}:${p.key}`} p={p} onClose={close} onSelect={select} live={live} />
                ))}
              </tbody>
            ))}
          </table>
        </div>
      )}
    </div>
  )
}

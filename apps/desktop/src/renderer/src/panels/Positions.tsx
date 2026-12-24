import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { nameOf } from '@shared/symbols'
import type { Position, Quote } from '@shared/types'
import { positionGreeks, positionPnl } from '@tasty-desk/core/pnl'
import { ActButton } from '../components/ActButton'
import { Empty, flashCell, LinkPicker, Toolbar } from '../components/common'
import { useRowWindow } from '../components/rowWindow'
import { fmtMoney, fmtPrice, fmtQty, fmtSigned, priceDecimals, signClass } from '../format'
import { linkTo, stageOrder, useAccount, useFreshness } from '../store/app'
import { usePositionTotals } from '../store/positionTotals'
import { getQuote, subscribeQuote, useThrottledQuotes } from '../store/quotes'
import type { PanelProps } from './types'

function setCellText(td: HTMLTableCellElement, text: string) {
  const n = td.firstChild
  if (n && n.nodeType === 3) (n as Text).data = text
  else td.textContent = text
}

/** What the live cells of a row say. */
function liveCells(p: Position, q: Quote | undefined, decimals: number) {
  const { mark, open, day } = positionPnl(p, q)
  const { delta } = positionGreeks(p, q)
  return { mark, open, day, texts: [fmtPrice(mark, decimals), fmtSigned(day), fmtSigned(open), delta !== undefined ? delta.toFixed(0) : '—'] }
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
    const decimals = priceDecimals(p.averageOpenPrice)

    const apply = (q: Quote | undefined) => {
      const { mark, open, day, texts } = liveCells(p, q, decimals)

      const markEl = markRef.current
      if (markEl) {
        const t = texts[0]
        if (t !== prevMarkTxt) {
          prevMarkTxt = t
          setCellText(markEl, t)
        }
        if (seeded && prevMark !== undefined && mark !== undefined && mark !== prevMark) flashCell(markEl, mark > prevMark ? 1 : -1)
        prevMark = mark
      }

      const dayEl = dayRef.current
      if (dayEl) {
        const t = texts[1]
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
        const t = texts[2]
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
        const t = texts[3]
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
    <tr className={p.stale ? 'not-current' : undefined} onClick={(e) => (e.target as Element).closest('td:not(.actions)') && onSelect(p)}>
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

/**
 * Keeps each column as wide as all rows together need while only some are
 * drawn, so that none shifts in a scroll. Every digit is equally wide: of the
 * numbers that differ only in digits, one is enough.
 */
function Widths({ positions }: { positions: Position[] }) {
  useThrottledQuotes(useMemo(() => positions.map((p) => p.streamerSymbol ?? ''), [positions]), 300)
  const names = useMemo(() => positions.map((p) => nameOf(p.symbol, p.instrumentType)).join('\n'), [positions])
  const columns = Array.from({ length: 6 }, () => new Set<string>())
  for (const p of positions) {
    const decimals = priceDecimals(p.averageOpenPrice)
    const texts = [fmtQty(p.quantity), fmtPrice(p.averageOpenPrice, decimals), ...liveCells(p, getQuote(p.streamerSymbol), decimals).texts]
    texts.forEach((t, i) => columns[i].add(t.replace(/\d/g, '0')))
  }
  return (
    <tfoot aria-hidden="true">
      <tr className="widths">
        <td className="sym">
          <div>{names}</div>
        </td>
        {columns.map((c, i) => (
          <td key={i} className="num">
            <div>{[...c].join('\n')}</div>
          </td>
        ))}
        <td />
      </tr>
    </tfoot>
  )
}

/** Also asks for the prices the rows show. */
function Totals({ positions }: { positions: Position[] }) {
  const { closedToday } = useAccount()
  const { day, open, waiting } = usePositionTotals(positions, closedToday, 300)
  return (
    <span className={`totals${waiting ? ' not-current' : ''}`} title={waiting}>
      Day <b className={signClass(day)}>{fmtMoney(day)}</b> · Open <b className={signClass(open)}>{fmtMoney(open)}</b>
    </span>
  )
}

export function Positions({ params, update }: PanelProps) {
  const { positions } = useAccount()
  // Cached (startup) positions are display only: no order is derived from them (H3).
  const live = useFreshness().live
  /** the rows in order: the positions by underlying, with the underlying above where it has several */
  const { lines, keys } = useMemo(() => {
    const m = new Map<string, Position[]>()
    for (const p of positions) {
      const k = p.underlying || p.symbol
      if (!m.has(k)) m.set(k, [])
      m.get(k)!.push(p)
    }
    const groups = [...m.entries()].sort((a, b) => a[0].localeCompare(b[0]))
    const lines = groups.flatMap(([u, ps]): (string | Position)[] => (ps.length > 1 ? [u, ...ps] : ps))
    return { lines, keys: lines.map((l) => (typeof l === 'string' ? `group:${l}` : `${params.link}:${l.accountNumber}:${l.key}`)) }
  }, [positions, params.link])
  const list = useRef<HTMLDivElement>(null)
  const canClose = (l: string | Position) => typeof l !== 'string' && live && !l.stale
  const { rows, all } = useRowWindow(list, keys, (at) => canClose(lines[at]))

  // The same functions until what they do changes, so that only the rows that changed redraw.
  const select = useCallback((p: Position) => linkTo(params.link, p.underlying), [params.link])

  /** the last Close found no ticket to go to */
  const [noTicket, setNoTicket] = useState(false)
  useEffect(() => setNoTicket(false), [params.link])

  const close = useCallback((p: Position) => {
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
  }, [live, params.link])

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
        <div className="scroll" ref={list}>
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
            <tbody>
              {rows.map((r) => {
                if ('after' in r)
                  return (
                    <tr key={`gap:${r.after}`} className="spacer-row">
                      <td colSpan={8} style={{ height: r.height }} />
                    </tr>
                  )
                const l = lines[r.at]
                return typeof l === 'string' ? (
                  <tr key={keys[r.at]} className="group-row">
                    <td colSpan={8}>{l}</td>
                  </tr>
                ) : (
                  <Row key={keys[r.at]} p={l} onClose={close} onSelect={select} live={canClose(l)} />
                )
              })}
            </tbody>
            {!all && <Widths positions={positions} />}
          </table>
        </div>
      )}
    </div>
  )
}

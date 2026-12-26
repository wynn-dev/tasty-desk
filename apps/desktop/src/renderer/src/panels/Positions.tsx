import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type RefObject } from 'react'
import { nameOf } from '@shared/symbols'
import type { Position, Quote } from '@shared/types'
import { newYorkDate } from '@tasty-desk/core/pnl'
import { alertItem, bare, cached, closeOrder, closeThis, columnMenu, copyItem, fillNew, showItems, shownFor, watchItem } from '../actions'
import { ActButton } from '../components/ActButton'
import { ColumnPicker } from '../components/ColumnPicker'
import { Empty, flashCell, LinkPicker, Toolbar } from '../components/common'
import { openMenu, tableKeys } from '../components/ContextMenu'
import { useRowWindow } from '../components/rowWindow'
import { fmtMoney, fmtQty, signClass } from '../format'
import { accountBox, linkTo, stageOrder, useAccount, useFreshness } from '../store/app'
import { positionColumns } from '../store/columns'
import { usePositionTotals } from '../store/positionTotals'
import { getQuote, subscribeQuote, useThrottledQuotes } from '../store/quotes'
import { copyItems } from '../tableText'
import { POSITION_COLUMNS, POSITION_GROUPS, positionFigures, type PositionColumn } from './positionColumns'
import type { PanelProps } from './types'

function setCellText(td: HTMLTableCellElement, text: string) {
  const n = td.firstChild
  if (n && n.nodeType === 3) (n as Text).data = text
  else td.textContent = text
}

interface RowProps {
  p: Position
  columns: readonly PositionColumn[]
  /** New York's date */
  today: string
  onClose: (p: Position) => void
  onSelect: (p: Position) => void
  onMenu: (e: MouseEvent, p: Position) => void
  live: boolean
}

const Row = memo(function Row({ p, columns, today, onClose, onSelect, onMenu, live }: RowProps) {
  const row = useRef<HTMLTableRowElement>(null)

  useLayoutEffect(() => {
    // after the symbol, a cell for each column
    const cells = columns.map((c, i) => ({ c, td: row.current!.cells[i + 1], text: undefined as string | undefined, sign: undefined as string | undefined }))
    let prevMark: number | undefined
    let seeded = false

    const apply = (q: Quote | undefined) => {
      const f = positionFigures(p, q, today)
      for (const cell of cells) {
        const { c, td } = cell
        if (seeded && c.still) continue
        const text = c.text(f)
        if (text !== cell.text) {
          cell.text = text
          setCellText(td, text)
        }
        if (c.sign) {
          const sign = signClass(c.sign(f))
          if (sign !== cell.sign) {
            cell.sign = sign
            td.className = sign ? `num ${sign}` : 'num'
          }
        }
        if (c.id === 'mark') {
          if (seeded && prevMark !== undefined && f.mark !== undefined && f.mark !== prevMark) flashCell(td, f.mark > prevMark ? 1 : -1)
          prevMark = f.mark
        }
      }
      seeded = true
    }

    apply(getQuote(p.streamerSymbol))
    return p.streamerSymbol ? subscribeQuote(p.streamerSymbol, apply) : undefined
  }, [p, columns, today])

  return (
    // A press crossing from Close into another cell clicks their common ancestor (the row).
    <tr ref={row} tabIndex={-1} className={p.stale ? 'not-current' : undefined} onContextMenu={(e) => onMenu(e, p)} onClick={(e) => (e.target as Element).closest('td:not(.actions)') && onSelect(p)}>
      <td className="sym" title={p.symbol}>
        {nameOf(p.symbol, p.instrumentType)}
      </td>
      {columns.map((c) => (
        <td key={c.id} className={c.muted ? 'num muted' : 'num'}>—</td>
      ))}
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
const Widths = memo(function Widths({ positions, columns, today }: Pick<RowProps, 'columns' | 'today'> & { positions: Position[] }) {
  useThrottledQuotes(useMemo(() => positions.map((p) => p.streamerSymbol ?? ''), [positions]), 300)
  const names = useMemo(() => positions.map((p) => nameOf(p.symbol, p.instrumentType)).join('\n'), [positions])
  const texts = columns.map(() => new Set<string>())
  for (const p of positions) {
    const f = positionFigures(p, getQuote(p.streamerSymbol), today)
    columns.forEach((c, i) => texts[i].add(c.text(f).replace(/\d/g, '0')))
  }
  return (
    <tfoot aria-hidden="true">
      <tr className="widths">
        <td className="sym">
          <div>{names}</div>
        </td>
        {texts.map((t, i) => (
          <td key={i} className="num">
            <div>{[...t].join('\n')}</div>
          </td>
        ))}
        <td />
      </tr>
    </tfoot>
  )
})

/** New York's date, as it changes: the days to an expiration count from it. */
function useToday() {
  const [today, setToday] = useState(() => newYorkDate(Date.now()))
  useEffect(() => {
    const t = setInterval(() => setToday(newYorkDate(Date.now())), 30_000)
    return () => clearInterval(t)
  }, [])
  return today
}

/**
 * More columns than fit scroll sideways between the symbol and Close, which
 * stay; the symbol goes along where it would leave less than one column to see.
 * A number shows only while all of it is clear of both, at any width and
 * scroll: half of "100" would read "10". Said once for a column, on the table:
 * a row does nothing for it. Returns how many columns are in view without a scroll.
 */
function useSideways(box: RefObject<HTMLDivElement | null>, columns: readonly PositionColumn[], shown: boolean): number {
  const [room, setRoom] = useState(columns.length)
  useLayoutEffect(() => {
    const el = box.current
    const table = el?.querySelector('table')
    const heads = [...(table?.tHead?.rows[0].cells ?? [])]
    if (!el || !table || !heads.length) return
    const between = heads.slice(1, -1)
    let places: { from: number; to: number }[] = []
    let start = 0
    let end = 0
    let at = -1

    const place = () => {
      at = el.scrollLeft
      const under = places.map((p) => p.from - at < start - 1 || p.to - at > end + 1)
      // none of them is where all fit: a toggle without a yes or no would flip it
      between.forEach((th, i) => th.classList.toggle('under', !!under[i]))
      table.dataset.under = under.flatMap((u, i) => (u ? [i + 2] : [])).join(' ')
      table.toggleAttribute('data-scrolled', at > 0)
    }
    const measure = () => {
      if (!el.clientWidth) return
      const symbol = heads[0].offsetWidth
      end = el.clientWidth - heads[heads.length - 1].offsetWidth
      places = between.map((th) => ({ from: th.offsetLeft, to: th.offsetLeft + th.offsetWidth }))
      const over = table.offsetWidth > el.clientWidth
      const pinned = over && end - symbol >= Math.max(0, ...between.map((th) => th.offsetWidth))
      start = pinned ? symbol : 0
      table.toggleAttribute('data-pinned', pinned)
      if (!over) places = []
      const beyond = places.findIndex((p) => p.to > end + 1)
      setRoom(beyond < 0 ? between.length : beyond)
      place()
    }
    const onScroll = () => {
      if (el.scrollLeft !== at) place()
    }
    const ro = new ResizeObserver(measure)
    for (const x of [el, table, ...heads]) ro.observe(x)
    el.addEventListener('scroll', onScroll, { passive: true })
    measure()
    return () => {
      ro.disconnect()
      el.removeEventListener('scroll', onScroll)
    }
  }, [columns, shown])
  return room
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
  const chosen = positionColumns.use()
  const columns = useMemo(() => POSITION_COLUMNS.filter((c) => chosen.includes(c.id)), [chosen])
  const today = useToday()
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

  const room = useSideways(list, columns, positions.length > 0)

  // The same functions until what they do changes, so that only the rows that changed redraw.
  const select = useCallback((p: Position) => linkTo(params.link, p.underlying), [params.link])

  /** the last Close found no ticket to go to */
  const [noTicket, setNoTicket] = useState(false)
  useEffect(() => setNoTicket(false), [params.link])

  const close = useCallback((p: Position) => {
    if (!live) return
    stageOrder(closeOrder(p, params.link), (taken) => setNoTicket(!taken))
  }, [live, params.link])

  /** the table as it is on screen, for what is copied: most rows of a long one are not drawn */
  const shown = useRef({ lines, columns, today })
  shown.current = { lines, columns, today }
  const cells = (p: Position) => [nameOf(p.symbol, p.instrumentType), ...shown.current.columns.map((c) => c.text(positionFigures(p, getQuote(p.streamerSymbol), shown.current.today)))]
  const table = () => [['Symbol', ...shown.current.columns.map((c) => c.head)], ...shown.current.lines.flatMap((l) => (typeof l === 'string' ? [] : [cells(l)]))]

  // About the position as the account has it now, wherever its row went meanwhile.
  const onMenu = useCallback((e: MouseEvent, { key, accountNumber, symbol, instrumentType }: Position) => {
    const title = nameOf(symbol, instrumentType)
    openMenu(e, () => {
      const p = accountBox.get().positions.find((x) => x.key === key && x.accountNumber === accountNumber)
      if (!p?.quantity) return `${title} is no longer among your positions.`
      const long = p.quantity > 0
      const instrument = bare(p.symbol, p.instrumentType, p.streamerSymbol)
      return {
        title,
        detail: `${long ? 'long' : 'short'} ${fmtQty(Math.abs(p.quantity))}`,
        items: [
          closeThis(p, params.link),
          { label: 'Add to position in ticket', hint: long ? 'buy' : 'sell', disabled: cached(p) ? 'Waiting for live account data: this position may have changed' : undefined, act: () => fillNew(params.link, instrument, long ? 'buy' : 'sell') },
          'line',
          ...showItems(params.link, shownFor(p, p.underlying)),
          alertItem(p.symbol),
          watchItem(instrument),
          'line',
          copyItem(p.symbol),
          ...copyItems(() => cells(p), table)
        ]
      }
    })
  }, [params.link])
  const onGroupMenu = (e: MouseEvent, underlying: string) => {
    const { accountNumber } = positions[0]
    openMenu(e, () =>
      !accountBox.get().positions.some((p) => p.accountNumber === accountNumber && (p.underlying || p.symbol) === underlying)
        ? `${underlying} is no longer among your positions.`
        : { title: underlying, items: [...showItems(params.link, underlying), watchItem(bare(underlying)), 'line', copyItems(() => [], table)[1]] }
    )
  }
  const onHeadMenu = (e: MouseEvent, c?: PositionColumn) => {
    const at = e.currentTarget.closest('.panel')!
    openMenu(e, () => c && !positionColumns.get().includes(c.id) ? `${c.name} is no longer shown here.` : columnMenu(at, c?.name, c && (() => positionColumns.set(shown.current.columns.flatMap((x) => (x.id === c.id ? [] : [x.id]))))))
  }

  return (
    <div className="panel">
      <Toolbar>
        <LinkPicker value={params.link} onChange={(link) => update({ link })} />
        <span className="muted count">{positions.length} position{positions.length === 1 ? '' : 's'}</span>
        <span className="spacer" />
        <Totals positions={positions} />
        <ColumnPicker
          groups={POSITION_GROUPS}
          chosen={chosen}
          visible={positions.length ? chosen.slice(0, room) : chosen}
          hint="Scroll sideways to see them all"
          onChange={positionColumns.set}
        />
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
          <table className="grid positions" {...tableKeys}>
            <thead>
              <tr>
                <th onContextMenu={(e) => onHeadMenu(e)}>Symbol</th>
                {columns.map((c) => (
                  <th key={c.id} className="num" title={c.title} onContextMenu={(e) => onHeadMenu(e, c)}>
                    {c.head}
                  </th>
                ))}
                <th />
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => {
                if ('after' in r)
                  return (
                    <tr key={`gap:${r.after}`} className="spacer-row">
                      <td colSpan={columns.length + 2} style={{ height: r.height }} />
                    </tr>
                  )
                const l = lines[r.at]
                return typeof l === 'string' ? (
                  <tr key={keys[r.at]} tabIndex={-1} className="group-row" onContextMenu={(e) => onGroupMenu(e, l)}>
                    <td colSpan={columns.length + 2}>
                      <span>{l}</span>
                    </td>
                  </tr>
                ) : (
                  <Row key={keys[r.at]} p={l} columns={columns} today={today} onClose={close} onSelect={select} onMenu={onMenu} live={canClose(l)} />
                )
              })}
            </tbody>
            {!all && <Widths positions={positions} columns={columns} today={today} />}
          </table>
        </div>
      )}
    </div>
  )
}

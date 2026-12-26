import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type RefObject } from 'react'
import { flushSync } from 'react-dom'
import { nameOf, underlyingSymbol } from '@shared/symbols'
import type { Position, Quote } from '@shared/types'
import { newYorkDate } from '@tasty-desk/core/pnl'
import { alertItem, bare, cached, closeOrder, closeThis, columnMenu, copyItem, fillNew, showItems, shownFor, watchItem } from '../actions'
import { ActButton } from '../components/ActButton'
import { ColumnPicker } from '../components/ColumnPicker'
import { Empty, flashCell, LinkPicker, Toolbar } from '../components/common'
import { copyRowKey, menuPlace, openMenu } from '../components/ContextMenu'
import { FindBox } from '../components/FindBox'
import { inUse, LATE, same, useHeldOrder } from '../components/heldOrder'
import { useKeepPlace } from '../components/keepPlace'
import { useRowWindow } from '../components/rowWindow'
import { SortTh } from '../components/sort'
import { fmtMoney, fmtQty, signClass } from '../format'
import { accountBox, linkTo, stageOrder, useAccount, useFreshness, useLinked } from '../store/app'
import { positionColumns } from '../store/columns'
import { usePositionTotals } from '../store/positionTotals'
import { getQuote, isLiveQuote, subscribeQuote, useThrottledQuotes } from '../store/quotes'
import { copyItems } from '../tableText'
import { POSITION_COLUMNS, POSITION_GROUPS, positionFigures, type PositionColumn } from './positionColumns'
import { columnTotal, finder, groupPositions, linesOf, sortPositions, underlyingOf, withHeadings, type PositionSort } from './positionList'
import type { BaseParams, PanelProps } from './types'

export interface PositionsParams extends BaseParams {
  sort?: PositionSort
  /** the underlyings whose positions are folded away under their heading */
  folded?: string[]
}

function setCellText(td: HTMLTableCellElement, text: string) {
  const n = td.firstChild
  if (n && n.nodeType === 3) (n as Text).data = text
  else td.textContent = text
}

interface RowProps {
  id: string
  p: Position
  columns: readonly PositionColumn[]
  /** New York's date */
  today: string
  onClose: (p: Position) => void
  onSelect: (p: Position) => void
  onMenu: (e: MouseEvent, p: Position) => void
  live: boolean
  /** it is of the symbol the linked panels show */
  linked: boolean
  /** where the arrow keys are */
  current: boolean
  /** one of several under their underlying */
  leg: boolean
  /** the account does not hold it any more, whatever is looked for: it stays, as it last was, only until the pointer and the keyboard leave the list */
  gone: boolean
}

const rowClass = (...names: (string | false | undefined)[]) => names.filter(Boolean).join(' ') || undefined

const Row = memo(function Row({ id, p, columns, today, onClose, onSelect, onMenu, live, linked, current, leg, gone }: RowProps) {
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
    return p.streamerSymbol && !gone ? subscribeQuote(p.streamerSymbol, apply) : undefined
  }, [p, columns, today, gone])

  return (
    // A press crossing from Close into another cell clicks their common ancestor (the row).
    <tr ref={row} data-key={id} className={rowClass(leg && 'leg', gone && 'dim', p.stale && 'not-current', linked && 'linked', current && 'current')} onContextMenu={(e) => onMenu(e, p)} onClick={(e) => (e.target as Element).closest('td:not(.actions)') && onSelect(p)}>
      <td className="sym" title={p.symbol}>
        {nameOf(p.symbol, p.instrumentType)}
      </td>
      {columns.map((c) => (
        <td key={c.id} className={c.muted ? 'num muted' : 'num'}>—</td>
      ))}
      <td className="actions">
        <ActButton
          className={rowClass('small row-action', gone && 'was')}
          disabled={!live}
          title={live ? 'Stage a closing order in the linked ticket' : 'Waiting for live account data: a cached position cannot be closed from here'}
          terms={`${p.quantity} ${nameOf(p.symbol, p.instrumentType)} · ${p.accountNumber}`}
          onAct={() => onClose(p)}
        >
          Close
        </ActButton>
        {gone && <span className="gone">Closed</span>}
      </td>
    </tr>
  )
})

interface HeadingProps {
  id: string
  name: string
  /** all of that underlying, also those a search leaves out: the total is of all of them */
  positions: Position[]
  /** how many of them are listed under it while a search is on */
  found?: number
  open: boolean
  columns: readonly PositionColumn[]
  today: string
  linked: boolean
  current: boolean
  onPress: (name: string) => void
  onMenu: (e: MouseEvent, name: string) => void
}

/** An underlying with several positions: what they add up to, and a press folds them. */
const Heading = memo(function Heading({ id, name, positions, found, open, columns, today, linked, current, onPress, onMenu }: HeadingProps) {
  useThrottledQuotes(useMemo(() => positions.map((p) => p.streamerSymbol ?? ''), [positions]), 300)
  return (
    <tr data-key={id} className={rowClass('group-row', linked && 'linked', current && 'current')} onContextMenu={(e) => onMenu(e, name)} onClick={() => onPress(name)}>
      <td>
        {/* Tab goes from Close to Close; here the arrow keys do it */}
        <button className="fold" tabIndex={-1} aria-expanded={open} aria-disabled={found !== undefined} title={found !== undefined ? 'Open while Find is on' : open ? `Fold ${name} (←)` : `Open ${name} (→)`}>
          <svg width={7} height={7} viewBox="0 0 7 7" aria-hidden="true">
            <path d={open ? 'M0.5 1.5H6.5L3.5 5.5z' : 'M1.5 0.5V6.5L5.5 3.5z'} fill="currentColor" />
          </svg>
          {/* the space is for what is copied */}
          {name}{' '}
          <span className="many">{found !== undefined && found < positions.length ? `${found} of ${positions.length}` : positions.length}</span>
        </button>
      </td>
      {columns.map((c) => {
        if (!c.total) return <td key={c.id} />
        const { value, waiting } = columnTotal(c, positions, getQuote, isLiveQuote, today)
        return (
          <td key={c.id} className={rowClass('num', c.sign && signClass(value), c.muted && 'muted', waiting && 'not-current')} title={waiting}>
            {c.total(value)}
          </td>
        )
      })}
      <td className="actions" />
    </tr>
  )
})

/**
 * Keeps each column as wide as all rows together need while only some are
 * drawn, so that none shifts in a scroll, a fold or a search. Every digit is equally wide: of the
 * numbers that differ only in digits, one is enough.
 */
const Widths = memo(function Widths({ positions, groups, columns, today }: Pick<RowProps, 'columns' | 'today'> & { positions: Position[]; groups: ReadonlyMap<string, Position[]> }) {
  useThrottledQuotes(useMemo(() => positions.map((p) => p.streamerSymbol ?? ''), [positions]), 300)
  const names = useMemo(() => positions.map((p) => nameOf(p.symbol, p.instrumentType)).join('\n'), [positions])
  const texts = columns.map(() => new Set<string>())
  for (const p of positions) {
    const f = positionFigures(p, getQuote(p.streamerSymbol), today)
    columns.forEach((c, i) => texts[i].add(c.text(f).replace(/\d/g, '0')))
  }
  for (const ps of groups.values()) {
    if (ps.length > 1) columns.forEach((c, i) => c.total && texts[i].add(c.total(columnTotal(c, ps, getQuote, isLiveQuote, today).value).replace(/\d/g, '0')))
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

/**
 * What is above and below the list keeps its height while the list is in use:
 * the sums get a digit longer, or a notice comes and goes, and no row moves.
 * `view`: what the person sorts by and finds; a change of that, or of the
 * panel's size, starts anew.
 */
function useHeldFrame(list: RefObject<HTMLDivElement | null>, view: string, shown: boolean) {
  const panel = useRef<HTMLDivElement>(null)
  const held = useRef('')
  const hold = () => {
    const el = panel.current!
    const [bar, foot] = [el.querySelector<HTMLElement>('.toolbar')!, el.querySelector<HTMLElement>('.notices')!]
    const now = inUse(list.current) ? `${el.clientWidth} ${el.clientHeight} ${view}` : ''
    if (held.current !== now) {
      bar.style.height = ''
      foot.style.removeProperty('--held')
    }
    held.current = now
    if (!now) return
    bar.style.height = `${bar.getBoundingClientRect().height}px`
    foot.style.setProperty('--held', `${foot.getBoundingClientRect().height}px`)
  }
  const latest = useRef(hold)
  useLayoutEffect(() => {
    latest.current = hold
    hold()
  })
  useLayoutEffect(() => {
    const ro = new ResizeObserver(() => latest.current())
    ro.observe(panel.current!)
    return () => ro.disconnect()
  }, [shown])
  return panel
}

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
    /** over Close: it says how many columns there still are to the right */
    const last = heads[heads.length - 1]
    let places: { from: number; to: number }[] = []
    let start = 0
    let end = 0
    let at = -1
    // Scrolled as far as it goes, nothing is under Close: zoomed out, the end is up to one pixel of the screen short.
    const underClose = (p: { to: number }) => p.to - at > end + 1 && places[places.length - 1].to - at > end + 1 / devicePixelRatio

    const place = () => {
      at = el.scrollLeft
      const under = places.map((p) => p.from - at < start - 2 || underClose(p))
      // none of them is where all fit: a toggle without a yes or no would flip it
      between.forEach((th, i) => th.classList.toggle('under', !!under[i]))
      table.dataset.under = under.flatMap((u, i) => (u ? [i + 2] : [])).join(' ')
      table.toggleAttribute('data-scrolled', at > 0)
      const more = places.filter(underClose).length
      last.title = more ? `${more} more to the right: click to see ${more > 1 ? 'them' : 'it'}` : ''
      if (more) last.dataset.more = `${more}`
      else delete last.dataset.more
    }
    const measure = () => {
      if (!el.clientWidth) return
      // to the fraction: rounded, a number could reach nearly 2 px under Close
      const symbol = heads[0].getBoundingClientRect().width
      const left = table.getBoundingClientRect().left
      end = last.getBoundingClientRect().left - el.getBoundingClientRect().left
      places = between.map((th) => th.getBoundingClientRect()).map((r) => ({ from: r.left - left, to: r.right - left }))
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
    // Tab goes to a head that is under either of them: scroll it clear.
    const onFocus = (e: FocusEvent) => {
      const p = places[between.findIndex((th) => th.contains(e.target as Node))]
      if (p) el.scrollLeft = Math.min(p.from - start, Math.max(p.to - end, el.scrollLeft))
    }
    const onMore = () => {
      const next = places.find(underClose)
      // one wider than the room ends at Close, so that the next click goes on from there
      if (next) el.scrollLeft = Math.max(next.from - start, next.to - end)
    }
    const ro = new ResizeObserver(measure)
    for (const x of [el, table, ...heads]) ro.observe(x)
    last.addEventListener('click', onMore)
    el.addEventListener('scroll', onScroll, { passive: true })
    table.tHead!.addEventListener('focusin', onFocus)
    measure()
    return () => {
      ro.disconnect()
      last.removeEventListener('click', onMore)
      table.tHead?.removeEventListener('focusin', onFocus)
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

/** The same array until what is in it changes. */
function useSame(list: readonly string[]): readonly string[] {
  const was = useRef(list)
  if (was.current !== list && (was.current.length !== list.length || was.current.some((x, i) => x !== list[i]))) was.current = list
  return was.current
}

/** What the linked panels show for a position: an option's underlying, and for a future the very contract, never just its product's front month. */
const shownOf = (p: Position) => underlyingSymbol(shownFor(p, p.underlying))

const NONE: string[] = []
const NO_POSITIONS: Position[] = []

export function Positions({ params, update }: PanelProps<PositionsParams>) {
  const { positions, accountNumber, selected } = useAccount()
  // Cached (startup) positions are display only: no order is derived from them (H3).
  const live = useFreshness().live
  const chosen = positionColumns.use()
  const columns = useMemo(() => POSITION_COLUMNS.filter((c) => chosen.includes(c.id)), [chosen])
  const today = useToday()
  /** the text in the find box: gone with the window */
  const [find, setFind] = useState('')
  const finding = !!find.trim()
  const groups = useMemo(() => groupPositions(positions), [positions])
  const found = useMemo(() => (finding ? positions.filter(finder(find, positions)) : positions), [positions, find, finding])

  const { link } = params
  const keyOf = (p: Position) => `${link}:${p.accountNumber}:${p.key}`
  const list = useRef<HTMLDivElement>(null)

  // ------------------------------------------------------------ the order
  // By a column that is not shown it would be in an order nobody can see or change.
  const sort = params.sort && (params.sort.by === 'symbol' || columns.some((c) => c.id === params.sort!.by)) ? params.sort : undefined
  const moving = !!sort && sort.by !== 'symbol' && !POSITION_COLUMNS.find((c) => c.id === sort.by)!.still
  useThrottledQuotes(useMemo(() => (moving ? found.map((p) => p.streamerSymbol ?? '') : NONE), [found, moving]), 2000)
  /** all that is held: a row that a search no longer finds stays current until the list is left */
  const byKey = useMemo(() => new Map(positions.map((p) => [keyOf(p), p])), [positions, link])
  const view = JSON.stringify([accountNumber ?? selected, find.trim(), sort])
  const now = withHeadings(sortPositions(finding ? groupPositions(found) : groups, sort, getQuote, today), groups, keyOf)
  // the link is in every key: with another one none of the rows is the same
  const held = useHeldOrder(list, now, `${link} ${view}`)
  const order = useSame(held.keys)

  // ----------------------------------------------------------- the folding
  const folded = params.folded ?? NONE
  /** what each row last showed: a position that is gone stays until the list is left */
  const drawn = useRef<ReadonlyMap<string, Position>>(new Map())
  const { at, lines, keys } = useMemo(() => {
    const at = new Map<string, Position>()
    for (const key of order) {
      const p = byKey.get(key) ?? drawn.current.get(key)
      if (p) at.set(key, p)
    }
    const lines = linesOf(order, at, finding ? NONE : folded)
    return { at, lines, keys: lines.map((l) => l.key) }
  }, [order, byKey, folded, finding])
  useLayoutEffect(() => {
    drawn.current = at
  })
  // what is folded away is in no order that shows
  const late = held.late && !same(keys, linesOf(now, byKey, finding ? NONE : folded).map((l) => l.key)) && LATE
  const several = [...groups].flatMap(([name, ps]) => (ps.length > 1 ? [name] : []))
  /** what the button for all of them does next */
  const away = finding || several.some((name) => !folded.includes(name))
  const fold = (name: string, on: boolean) => update({ folded: on ? [...folded, name] : folded.filter((n) => n !== name) })

  /** the row the arrow keys are on: the last one pressed or gone to */
  const [current, setCurrent] = useState<string>()
  const canClose = (l: (typeof lines)[number]) => !!l.p && live && !l.p.stale && byKey.has(l.key)
  const { rows, all } = useRowWindow(list, keys, (at) => canClose(lines[at]), current)
  useKeepPlace(list, view, keys.length > 0)
  const panel = useHeldFrame(list, view, keys.length > 0)
  const room = useSideways(list, columns, keys.length > 0)

  // ------------------------------------------------------- the linked symbol
  const linked = useLinked(link)
  const isLinked = (p: Position) => !!linked && (shownOf(p) === linked.symbol || p.symbol === linked.symbol || p.underlying === linked.symbol)
  // The same functions until what they do changes, so that only the rows that changed redraw.
  const select = useCallback((p: Position) => linkTo(link, shownOf(p)), [link])
  /** A heading shows what its first position does: of two contracts of a future, one that is held. */
  const shownUnder = (name: string) => {
    const first = groups.get(name)?.[0]
    return first ? shownOf(first) : name
  }
  /** Opening an underlying is looking at it, so the linked panels show it, as with any other row. Folding it is not. */
  const press = (name: string) => {
    const was = folded.includes(name)
    if (!finding) fold(name, !was)
    if (finding || was) linkTo(link, shownUnder(name))
  }
  const latest = useRef(press)
  useLayoutEffect(() => {
    latest.current = press
  })
  const onPress = useCallback((name: string) => latest.current(name), [])

  /** ↑ and ↓ go to the row above or below and show its symbol in the linked panels; ← and → fold and open an underlying. No key here closes a position. */
  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape' && find) return setFind('')
    // the row a key is about: the one the focus is in, as on its Close, or else the marked one
    const on = (e.target as Element).closest<HTMLTableRowElement>('tr[data-key]') ?? list.current!.querySelector<HTMLTableRowElement>('tr.current')
    if (copyRowKey(e, on) || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return
    const from = keys.indexOf(on?.dataset.key ?? '')
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      const l = lines[from]
      const shut = e.key === 'ArrowLeft'
      // Anywhere else they scroll sideways, and from a position back to the left first.
      if (!l || finding || (l.p && !(l.leg && shut && !list.current!.scrollLeft))) return
      const head = l.p ? lines.findLast((h, i) => i < from && !h.p)! : l
      if (head.p || folded.includes(head.name) === shut) return
      e.preventDefault()
      setCurrent(head.key)
      return fold(head.name, shut)
    }
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return
    e.preventDefault()
    const down = e.key === 'ArrowDown'
    const at = from >= 0 ? from : lines.findIndex((l) => (l.p ? isLinked(l.p) : groups.get(l.name)?.some(isLinked)))
    goTo(at < 0 ? (down ? 0 : keys.length - 1) : Math.min(keys.length - 1, Math.max(0, at + (down ? 1 : -1))))
  }
  const goTo = (to: number) => {
    const box = list.current
    if (!box) return
    // off a button that Enter or Space would press
    box.focus({ preventScroll: true })
    // a row out of view is drawn first
    flushSync(() => setCurrent(keys[to]))
    const row = box.querySelector(`[data-key="${CSS.escape(keys[to])}"]`)!
    row.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    // and clear of the column names
    box.scrollTop -= Math.max(0, box.querySelector('th')!.getBoundingClientRect().bottom - row.getBoundingClientRect().top)
    const l = lines[to]
    const symbol = l.p ? shownOf(l.p) : shownUnder(l.name)
    if (link !== 'none' && symbol !== linked?.symbol) linkTo(link, symbol)
  }

  // The menu key is for the row the arrows are on, also from a header: the list keeps the focus, as a row can go.
  useLayoutEffect(() => {
    const box = list.current
    if (!box) return
    const row = box.querySelector('tr.current')
    for (const el of [box, ...box.querySelectorAll('th button')])
      menuPlace(el, row ?? el, () => {
        const r = row?.getBoundingClientRect()
        return r && { x: r.left + 12, y: r.bottom - 4 }
      })
  })

  /** the last Close found no ticket to go to */
  const [noTicket, setNoTicket] = useState(false)
  useEffect(() => setNoTicket(false), [link])

  const close = useCallback((p: Position) => {
    if (!live) return
    stageOrder(closeOrder(p, link), (taken) => setNoTicket(!taken))
  }, [live, link])

  /** the table as it is on screen, for what is copied: most rows of a long one are not drawn */
  const asShown = { lines, columns, today, groups, byKey, folded: finding ? NONE : folded }
  const shown = useRef(asShown)
  shown.current = asShown
  const cells = (p: Position) => [nameOf(p.symbol, p.instrumentType), ...shown.current.columns.map((c) => c.text(positionFigures(p, getQuote(p.streamerSymbol), shown.current.today)))]
  const sums = (name: string) => {
    const { columns, groups, today } = shown.current
    const ps = groups.get(name) ?? NO_POSITIONS
    return [`${name} ${ps.length}`, ...columns.map((c) => c.total?.(columnTotal(c, ps, getQuote, isLiveQuote, today).value) ?? '')]
  }
  /** Each position held once: an underlying that is folded is its one line, one that is open is its positions. */
  const table = () => {
    const { lines, columns, byKey, folded } = shown.current
    return [['Symbol', ...columns.map((c) => c.head)], ...lines.flatMap((l) => (l.p ? (byKey.has(l.key) ? [cells(l.p)] : []) : folded.includes(l.name) ? [sums(l.name)] : []))]
  }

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
          closeThis(p, link),
          { label: 'Add to position in ticket', hint: long ? 'buy' : 'sell', disabled: cached(p) ? 'Waiting for live account data: this position may have changed' : undefined, act: () => fillNew(link, instrument, long ? 'buy' : 'sell') },
          'line',
          ...showItems(link, shownOf(p)),
          alertItem(p.symbol),
          watchItem(instrument),
          'line',
          copyItem(p.symbol),
          ...copyItems(() => cells(p), table)
        ]
      }
    })
  }, [link])
  const onGroupMenu = useCallback((e: MouseEvent, underlying: string) => {
    const first = shown.current.groups.get(underlying)?.[0]
    openMenu(e, () =>
      !accountBox.get().positions.some((p) => p.accountNumber === first?.accountNumber && underlyingOf(p) === underlying)
        ? `${underlying} is no longer among your positions.`
        : { title: underlying, items: [...showItems(link, first ? shownOf(first) : underlying), watchItem(bare(underlying)), 'line', ...copyItems(() => sums(underlying), table)] }
    )
  }, [link])
  const onHeadMenu = (e: MouseEvent) => {
    const at = e.currentTarget.closest('.panel')!
    const i = (e.target as Element).closest('th')?.cellIndex ?? 0
    if (i > columns.length) return
    const c = i > 0 ? columns[i - 1] : undefined
    openMenu(e, () => c && !positionColumns.get().includes(c.id) ? `${c.name} is no longer shown here.` : columnMenu(at, c?.name, c && (() => positionColumns.set(shown.current.columns.flatMap((x) => (x.id === c.id ? [] : [x.id]))))))
  }

  const unfound = positions.length - found.length
  return (
    <div className="panel" ref={panel}>
      <Toolbar>
        <LinkPicker value={link} onChange={(link) => update({ link })} />
        <span className="muted count">{positions.length} position{positions.length === 1 ? '' : 's'}</span>
        <FindBox text={find} onText={setFind} label="Find positions" found={found.length} of={positions.length} onGo={() => goTo(lines.findIndex((l) => l.p && now.includes(l.key)))} />
        <span className="spacer" />
        <Totals positions={positions} />
        {several.length > 0 && (
          <button className="fold-all" disabled={finding} aria-label={away ? 'Fold all' : 'Open all'} title={finding ? 'Open while Find is on' : away ? 'Fold all: one line for each underlying' : 'Open all: every position'} onClick={() => update({ folded: away ? [...new Set([...folded, ...several])] : [] })}>
            <svg width={9} height={12} viewBox="0 0 9 12" fill="none" stroke="currentColor" strokeWidth={1.4} aria-hidden="true">
              <path d={away ? 'M1 1l3.5 3.5L8 1M1 11l3.5-3.5L8 11' : 'M1 4.5L4.5 1 8 4.5M1 7.5L4.5 11 8 7.5'} />
            </svg>
            <span>{away ? 'Fold all' : 'Open all'}</span>
          </button>
        )}
        <ColumnPicker
          groups={POSITION_GROUPS}
          chosen={chosen}
          visible={positions.length ? chosen.slice(0, room) : chosen}
          hint="Scroll sideways to see them all"
          onChange={positionColumns.set}
        />
      </Toolbar>
      <div className="notices foot">
        {noTicket && (
          <div className="warn-box">
            Nothing was staged. No open ticket shares this panel's link: show one with the same link, then click Close again.{' '}
            <button className="small ghost" onClick={() => setNoTicket(false)}>
              Dismiss
            </button>
          </div>
        )}
        {unfound > 0 && (
          <div className="find-on" role="note">
            Find is on: showing {found.length} of your {positions.length} positions
            <button className="small ghost" onClick={() => setFind('')}>
              Show all
            </button>
          </div>
        )}
      </div>
      {!keys.length ? (
        <Empty>{positions.length ? `No position matches “${find.trim()}”` : 'No open positions'}</Empty>
      ) : (
        <div className="scroll positions-list" ref={list} tabIndex={0} aria-label="Positions" onKeyDown={onKey} onMouseDown={(e) => setCurrent((e.target as Element).closest<HTMLElement>('[data-key]')?.dataset.key)} {...held.watch}>
          <table className="grid positions">
            {/* a click on a header leaves the keyboard where it was */}
            <thead onMouseDown={(e) => e.preventDefault()} onContextMenu={onHeadMenu}>
              <tr>
                <SortTh by="symbol" sort={sort} late={late} first="asc" onSort={(sort) => update({ sort })}>
                  Symbol
                </SortTh>
                {columns.map((c) => (
                  <SortTh key={c.id} by={c.id} className="num" sort={sort} late={late} title={c.title} onSort={(sort) => update({ sort })}>
                    {c.head}
                  </SortTh>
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
                const props = { id: l.key, columns, today, current: l.key === current }
                if (l.p) return <Row key={l.key} {...props} p={l.p} onClose={close} onSelect={select} onMenu={onMenu} live={canClose(l)} linked={isLinked(l.p)} leg={l.leg} gone={!byKey.has(l.key)} />
                const ps = groups.get(l.name) ?? NO_POSITIONS
                return <Heading key={l.key} {...props} name={l.name} positions={ps} found={finding ? l.found : undefined} open={finding || !folded.includes(l.name)} linked={ps.some(isLinked)} onPress={onPress} onMenu={onGroupMenu} />
              })}
            </tbody>
            {(!all || at.size > lines.filter((l) => l.p).length) && <Widths positions={positions} groups={groups} columns={columns} today={today} />}
          </table>
        </div>
      )}
    </div>
  )
}

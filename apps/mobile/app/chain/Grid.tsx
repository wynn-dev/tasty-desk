// The strikes, dearest at the top: calls on the left, puts mirrored on the
// right, and a chart beside them on the same price scale. The canvas reads
// quotes and the underlying price while it draws, so nothing here renders on a
// tick. Tap a bid to sell, an ask to buy; that stages a leg and nothing else.
import { chainMarks, type ChainMark, type ExpirationView } from '@tasty-desk/core/options'
import type { ChainExpiration, ChainStrike, Instrument, OptionChain, TickSize } from '@tasty-desk/core/types'
import * as UI from 'one/ui'
import { Gestures, useGesture } from 'one/gestures'
import { useValue } from 'one/values'
import { memo, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { useSize } from '../size'
import { spotOf } from '../../lib/analytics'
import { cellText, CHAIN_ROW, priceAway, putSide, type ChainColumnsFit, type SideColumn } from '../../lib/chain'
import { account } from '../../lib/data'
import { px } from '../../lib/format'
import { optionInstrument } from '../../lib/options'
import { freshTick, getQuote, isFresh, quoteTick, useFresh, useQuote } from '../../lib/quotes'
import { useStore } from '../../lib/store'
import { placeNames, rowOf, tagAt, type Named, type Strikes } from '../../lib/strikeScale'
import type { TicketDraft } from '../../lib/ticket'
import { pt } from '../../lib/textScale'
import { followed } from '../../lib/followed'
import { useOrders } from '../../lib/useOrders'
import { CanvasGrid, type GridCell, type GridColumn, type GridGeometry, type GridHandle, type SkContext } from '../grid/CanvasGrid'
import { box, dash, label, line, rbox, textWidth } from '../grid/ink'
import { useOpenAt, type ScrollEvent } from '../grid/openAt'
import { useTaps } from '../grid/taps'
import { ACCENT, type GridPalette } from '../grid/textCache'
import { useGridMode, usePalette } from '../theme'
import { ScreenShown } from '../visible'
import { SIGMAS, useGround } from './ground'
import { paintBars, useSideBars } from './sideChart'

export interface ChainGridProps {
  chain: OptionChain
  exp: ChainExpiration
  view?: ExpirationView
  /** the dearest first */
  rows: ChainStrike[]
  fit: ChainColumnsFit
  /** points the chart beside the strikes takes; 0 without one */
  side: number
  /** a chart of its own stands beside them and takes its heights from the rows */
  beside: boolean
  marks: Map<string, MarkTag[]>
  /** changes when the chain should open again, on `openStrike` or else at the money */
  openKey: string
  openStrike?: number
  /** what the system's bars cover at the foot */
  foot: number
  spotSym: string
  draft: TicketDraft
  onStage: (inst: Instrument, side: 'buy' | 'sell') => void
  /** the price left the view, or came back into it */
  onAway: (away: PriceAway) => void
}

/** Which way the price is when it is scrolled out of view. */
export type PriceAway = ReturnType<typeof priceAway>

const stagedSide = (draft: TicketDraft, symbol: string) => draft.legs.find((l) => l.instrument.symbol === symbol)?.side
const strikeText = (k: number) => String(k)

/** The place the chain opens at: the strike asked for, else the price, else the middle of the list. */
function openRow(p: ChainGridProps, strikes: Strikes): number {
  const asked = p.openStrike === undefined ? -1 : strikes.indexOf(p.openStrike)
  return asked >= 0 ? asked + 0.5 : (rowOf(strikes, spotOf(p.spotSym)) ?? strikes.length / 2)
}

const strikesOf = (rows: readonly ChainStrike[]): Strikes => rows.map((r) => r.strike)

interface MarkTag {
  text: string
  tone: 'up' | 'down' | 'stale'
  order?: boolean
  unconfirmed?: boolean
}

const signedCount = (n: number) => (n > 0 ? `+${n}` : `−${-n}`)

function tagsFor(m: ChainMark): MarkTag[] {
  const tags: MarkTag[] = []
  if (m.quantity) tags.push({ text: signedCount(m.quantity), tone: m.stale ? 'stale' : m.quantity > 0 ? 'up' : 'down' })
  for (const side of ['buy', 'sell'] as const) {
    const orders = m.orders.filter((o) => o.side === side)
    if (!orders.length) continue
    const quantity = orders.reduce((sum, o) => sum + o.quantity, 0)
    const unconfirmed = orders.some((o) => o.unconfirmed)
    tags.push({
      text: signedCount(side === 'buy' ? quantity : -quantity) + (unconfirmed ? '?' : ''),
      tone: unconfirmed ? 'stale' : side === 'buy' ? 'up' : 'down',
      order: true,
      unconfirmed
    })
  }
  return tags
}

/** What is held and what works, by contract. */
export function useChainMarks() {
  const a = useStore(account)
  const { working } = useOrders()
  return useMemo(() => {
    const mine = a?.accountNumber ?? a?.selected
    const marks = new Map<string, MarkTag[]>()
    for (const [symbol, m] of chainMarks((a?.positions ?? []).filter((x) => !mine || x.accountNumber === mine), working)) marks.set(symbol, tagsFor(m))
    return marks
  }, [a, working])
}

export function ChainGrid(p: ChainGridProps) {
  return useGridMode() === 'canvas' ? <CanvasChain {...p} /> : <TextChain {...p} />
}

/** Says when the price's tag leaves the view, and which way: the strikes' heading then names it. */
function useAway(p: ChainGridProps): (top: number, height: number) => void {
  const strikes = useMemo(() => strikesOf(p.rows), [p.rows])
  const props = useRef({ ...p, strikes })
  props.current = { ...p, strikes }
  const at = useRef({ top: 0, height: 0 })
  const said = useRef<PriceAway>(null)
  const tag = useRef<number | undefined>(undefined)
  const look = useCallback(() => {
    const { strikes, spotSym, fit, onAway } = props.current
    const { top, height } = at.current
    const row = height ? rowOf(strikes, spotOf(spotSym)) : undefined
    const y = row === undefined ? undefined : row * CHAIN_ROW
    if (y !== undefined) tag.current = tagAt(y, strikes.length, CHAIN_ROW, OFF, TAG, tag.current)
    const now = y === undefined ? null : priceAway((tag.current ?? y) - top / fit.zoom, height / fit.zoom)
    if (now !== said.current) onAway((said.current = now))
  }, [])
  // the price moves, or the rows do
  useEffect(() => quoteTick.subscribe(look), [look])
  useEffect(look, [look, p.rows, p.spotSym, p.fit])
  useEffect(() => () => props.current.onAway(null), [])
  return useCallback(
    (top, height) => {
      at.current = { top, height }
      look()
    },
    [look]
  )
}

// ------------------------------------------------------------------ canvas

type Col = { kind: 'chart' } | { kind: 'strike' } | { kind: 'cell'; call: boolean; col: SideColumn }

/** half the height of the price's tag, and of a strike's figures */
const TAG = 9.5
const FIGURES = 6.5
/** the least from the middle of the tag to the middle of a strike's row: about in the middle of the gap */
const OFF = TAG + FIGURES + 2

/** Tells the chart beside the rows where they are, and lets a finger on it move them. Returns what to call when they moved. */
function useFollowers(handle: { current: GridHandle | null }, on: boolean, strikes: Strikes, rowHeight: number): (top: number, height: number) => void {
  const listeners = useRef(new Set<() => void>()).current
  const [high, setHigh] = useState(0)
  useEffect(() => {
    if (!on || !high || !handle.current) return
    const { top } = handle.current.box()
    let coast = 0
    const rest = () => cancelAnimationFrame(coast)
    followed.set({
      strikes,
      rowHeight,
      offset: () => top - (handle.current?.top() ?? 0),
      onScroll: (moved) => {
        listeners.add(moved)
        return () => listeners.delete(moved)
      },
      drag: (dy) => {
        rest()
        handle.current?.move(handle.current.top() - dy)
      },
      end: (velocity) => {
        rest()
        // as the system's own lists slow down
        let v = velocity / 1000
        let was = performance.now()
        let stood = handle.current?.top() ?? 0
        const step = () => {
          const h = handle.current
          const now = performance.now()
          const ms = Math.min(50, now - was)
          was = now
          v *= 0.998 ** ms
          // a finger on the rows themselves took over
          if (!h || Math.abs(v) < 0.02 || Math.abs(h.top() - stood) > 1) return
          const to = h.top() - v * ms
          stood = h.move(to)
          if (stood === to) coast = requestAnimationFrame(step)
        }
        coast = requestAnimationFrame(step)
      }
    })
    return () => {
      rest()
      followed.set(null)
    }
  }, [handle, on, high, strikes, rowHeight, listeners])
  return useCallback(
    (_, height) => {
      setHigh(height)
      for (const l of listeners) l()
    },
    [listeners]
  )
}

function CanvasChain(p: ChainGridProps) {
  const pal = usePalette()
  const { marks, side } = p
  const { zoom } = p.fit
  const strikes = useMemo(() => strikesOf(p.rows), [p.rows])
  const handle = useRef<GridHandle | null>(null)
  const up = useContext(ScreenShown)
  const beside = p.beside && up
  const away = useAway(p)
  const follow = useFollowers(handle, beside, strikes, CHAIN_ROW * zoom)
  const onView = useCallback((top: number, height: number) => (away(top, height), follow(top, height)), [away, follow])
  const ground = useGround({ chain: p.chain, draft: p.draft, spotSym: p.spotSym, move: p.view?.move, pal, beside })
  const sideBars = useSideBars(p.chain.underlying, side ? p.spotSym : undefined)
  const cols = useMemo<Col[]>(
    () => [
      ...(side ? [{ kind: 'chart' as const }] : []),
      ...p.fit.side.map((col) => ({ kind: 'cell' as const, call: true, col })),
      { kind: 'strike' as const },
      ...putSide(p.fit.side).map((col) => ({ kind: 'cell' as const, call: false, col }))
    ],
    [p.fit, side]
  )
  const columns = useMemo<GridColumn[]>(
    () =>
      cols.map((c, i) =>
        c.kind === 'chart' ? { id: 'chart', width: side / zoom, align: 'left' } : c.kind === 'strike' ? { id: 'strike', width: p.fit.strikeWidth, align: 'center' } : { id: `${c.call ? 'c' : 'p'}${i}`, width: c.col.width, align: 'right' }
      ),
    [cols, p.fit, side, zoom]
  )
  const signals = useMemo(() => [quoteTick, freshTick, sideBars.changed], [sideBars])
  const live = useFresh(p.spotSym)
  const ticks = p.exp.tickSizes ?? p.chain.tickSizes
  const t = p.view?.t ?? p.exp.t
  // where the price's tag stood last, from the top of the first row
  const tag = useRef<number | undefined>(undefined)

  const cell = (r: number, ci: number): GridCell | null => {
    const row = p.rows[r]
    const c = cols[ci]
    if (!row || !c || c.kind === 'chart') return null
    const spot = spotOf(p.spotSym)
    // it stays on its row's line whatever the price does: nobody may have to guess which bid is its own
    if (c.kind === 'strike') return { text: strikeText(row.strike), color: pal.strong, weight: 700 }
    const sym = c.call ? row.callStreamer : row.putStreamer
    const q = getQuote(sym)
    const itm = spot !== undefined && (c.call ? row.strike < spot : row.strike > spot)
    const text = cellText(c.col.id, q, { strike: row.strike, call: c.call, spot, t, ticks })
    const bg = itm ? pal.itm : undefined
    if (c.col.id !== 'bid' && c.col.id !== 'ask') return { text, color: isFresh(sym) ? pal.muted : pal.stale, bg, size: 13 }
    const staged = stagedSide(p.draft, c.call ? row.call : row.put)
    if (staged === (c.col.id === 'bid' ? 'sell' : 'buy')) return { text, color: '#ffffff', bg, pill: staged === 'sell' ? pal.sell : pal.buy, weight: 600 }
    return { text, color: isFresh(sym) ? pal.text : pal.stale, bg }
  }

  /** A line across a row leaves the row's figures free. */
  const across = (g: GridGeometry, y: number, from: number, draw: (x: number, width: number) => void) => {
    const row = Math.floor((y + g.top) / g.rowHeight)
    const near = Math.abs((row + 0.5) * g.rowHeight - g.top - y) < FIGURES + 2
    let x = from
    for (const [x0, x1] of near ? g.texts(row) : []) {
      if (x0 - 3 > x) draw(x, x0 - 3 - x)
      x = Math.max(x, x1 + 3)
    }
    if (g.width > x) draw(x, g.width - x)
  }

  const under = (c: SkContext, g: GridGeometry) => {
    const spot = spotOf(p.spotSym)
    const at = (price: number) => rowOf(strikes, price)! * g.rowHeight - g.top
    if (spot === undefined || strikes.length < 2) return
    const move = p.view?.move
    const names: Named[] = []
    const { zones, levels } = ground.current
    if (side) {
      const w = side / zoom
      for (const z of zones) {
        const y0 = Math.max(0, z.to === undefined ? 0 : at(z.to))
        const y1 = Math.min(g.height, at(z.from ?? 0))
        if (y1 > y0) box(c, 0, y0, w, y1 - y0, z.color)
      }
      for (const l of levels) {
        const y = at(l.price)
        if (y < 0 || y > g.height) continue
        dash(c, 0, y, w, false, l.color, 1.5, 3, 1)
        names.push({ y, text: l.text, up: false })
      }
    }
    for (const s of move ? SIGMAS : []) {
      const y = at(spot + s.n * move!)
      if (y < -20 || y > g.height + 20) continue
      across(g, y, 0, (x, w) => dash(c, x, y, w, false, ACCENT.fill, 3, 4, 1, 0.55))
      names.push({ y, text: s.text, up: s.n > 0 })
    }
    const edge = side ? paintBars(c, g, sideBars.bars.current, strikes, side / zoom, spot, pal) : 0
    if (side) for (const n of placeNames(names, 15)) label(c, n.text, 6, n.y + (n.up ? -8 : 8), n.text.endsWith('σ') ? pal.accent : pal.strong, 11, 'left', 600)
    const y = at(spot)
    const tone = isFresh(p.spotSym) ? ACCENT.fill : pal.stale
    if (y >= 0 && y <= g.height) across(g, y, edge, (x, w) => line(c, x, y, x + w, y, tone, 1.5))
  }

  const overlay = (c: SkContext, g: GridGeometry) => {
    const si = cols.findIndex((x) => x.kind === 'strike')
    const [x0, x1] = [g.xs[si], g.xs[si + 1]]
    for (let r = g.first; r < g.last; r++) {
      const y = (r + 1) * g.rowHeight - g.top - 12.5
      paintMark(c, marks.get(p.rows[r].call), x0 - 3, y, 'right', pal)
      paintMark(c, marks.get(p.rows[r].put), x1 + 3, y, 'left', pal)
    }
    const spot = spotOf(p.spotSym)
    const row = rowOf(strikes, spot)
    if (row === undefined || spot === undefined) return
    const at = (tag.current = tagAt(row * g.rowHeight, strikes.length, g.rowHeight, OFF, TAG, tag.current))
    // no room in the gap: the line says where it is, the header and the bar how much
    if (at === undefined) return
    const y = at - g.top
    // scrolled past the money: the strikes' heading says where it is (useAway), over no strike
    if (priceAway(y, g.height - p.foot / zoom) !== null) return
    const live = isFresh(p.spotSym)
    const text = px(spot)
    const w = textWidth(text, 13, 700) + 10
    const x = (x0 + x1) / 2
    // one wider than the strikes would cover what is held in the row over it
    const over = p.rows[Math.round(at / g.rowHeight) - 1]
    if (w > x1 - x0 && over && (marks.has(over.call) || marks.has(over.put))) return
    rbox(c, x - w / 2, y - TAG, w, 2 * TAG, 6, live ? ACCENT.fill : pal.stale)
    label(c, text, x, y, live ? ACCENT.ink : pal.panel, 13, 'center', 700)
  }

  return (
    <CanvasGrid
      handle={handle}
      rows={p.rows.length}
      zoom={zoom}
      rowHeight={CHAIN_ROW}
      columns={columns}
      cell={cell}
      palette={pal}
      signals={signals}
      openAt={{ key: p.openKey, row: openRow(p, strikes), live }}
      rowId={(r) => p.rows[r]?.strike ?? r}
      foot={p.foot}
      onView={onView}
      under={under}
      overlay={overlay}
      testID="chain-canvas"
      onTap={(r, ci) => {
        const row = p.rows[r]
        const c = cols[ci]
        if (!row || c?.kind !== 'cell' || (c.col.id !== 'bid' && c.col.id !== 'ask')) return
        p.onStage(optionInstrument(p.chain, p.exp, row, c.call ? 'C' : 'P'), c.col.id === 'bid' ? 'sell' : 'buy')
      }}
    />
  )
}

/** A position as a filled tag in its direction's colour, a working order as an outlined one. */
function paintMark(c: SkContext, tags: MarkTag[] | undefined, x: number, y: number, side: 'left' | 'right', pal: GridPalette) {
  if (!tags) return
  let at = x
  for (const { text, tone, order } of tags) {
    const w = textWidth(text, 9, 700) + 5
    const x0 = side === 'left' ? at : at - w
    rbox(c, x0, y, w, 12, 3, order ? pal.panel : pal[tone], order ? pal[tone] : undefined)
    label(c, text, x0 + w / 2, y + 6, order ? pal[tone] : pal.panel, 9, 'center', 700)
    at += side === 'left' ? w + 1 : -(w + 1)
  }
}

// ------------------------------------------------------------------ text

function TextChain(p: ChainGridProps) {
  const rowH = CHAIN_ROW * p.fit.zoom
  const host = useRef<HTMLDivElement | null>(null)
  const { w: width, h: height } = useSize(host)
  const offset = useValue(0)
  const onView = useAway(p)
  useEffect(() => {
    onView(offset.get(), height)
    return offset.subscribe(() => onView(offset.get(), height))
  }, [offset, height, onView])
  const { marks } = p
  useQuote(p.spotSym)
  const live = useFresh(p.spotSym)
  const spot = spotOf(p.spotSym)
  const strikes = useMemo(() => strikesOf(p.rows), [p.rows])
  const line = rowOf(strikes, spot)
  const move = p.view?.move
  const place = useOpenAt({ openAt: { key: p.openKey, row: openRow(p, strikes), live }, rows: p.rows.length, rowHeight: rowH, width, height, offset, rowId: (r) => p.rows[r]?.strike ?? r })
  const taps = useTaps()
  const touches = useGesture(useMemo(() => Gestures.tap({ onPointers: taps.onPointers }), [taps]))
  const tapped = useRef(place.tapped)
  tapped.current = place.tapped
  const rows = useRef(p.rows)
  rows.current = p.rows
  const { onStage } = p
  const stage = useCallback(
    (inst: Instrument, side: 'buy' | 'sell') => {
      if (!taps.clicks()) return
      tapped.current(rows.current.findIndex((r) => r.call === inst.symbol || r.put === inst.symbol))
      onStage(inst, side)
    },
    [onStage, taps]
  )
  const ticks = p.exp.tickSizes ?? p.chain.tickSizes
  return (
    <div ref={host} className="col" style={{ flex: 1, '--fs': String(p.fit.zoom) }} data-testid="chain-rows">
      <UI.Scroll
        style={{ flex: 1 }}
        scrollOffset={offset}
        {...place.props}
        onScroll={(e: ScrollEvent) => {
          taps.onScroll(e)
          place.props.onScroll(e)
          onView(e.offset.y, height)
        }}
      >
        <div ref={touches} style={{ height: p.rows.length * rowH + p.foot, position: 'relative' }}>
          {p.rows.map((r) => (
            <ChainRow key={r.call} chain={p.chain} exp={p.exp} row={r} fit={p.fit} below={spot !== undefined && r.strike < spot} above={spot !== undefined && r.strike > spot} spot={spot} t={p.view?.t} ticks={ticks} draft={p.draft} call={marks.get(r.call)} put={marks.get(r.put)} onStage={stage} />
          ))}
          {line === undefined ? null : <div className="atmLine" style={{ top: line * rowH - 1 }} data-testid="chain-atm" />}
          {spot === undefined || !move ? null : SIGMAS.map((s) => (
            <div key={s.text} className="sigmaLine" style={{ top: rowOf(strikes, spot + s.n * move)! * rowH - 1 }}>
              <span className="sigmaTag">{s.text}</span>
            </div>
          ))}
        </div>
      </UI.Scroll>
    </div>
  )
}

const ChainRow = memo(function ChainRow(p: {
  chain: OptionChain
  exp: ChainExpiration
  row: ChainStrike
  fit: ChainColumnsFit
  below: boolean
  above: boolean
  spot?: number
  t?: number
  ticks?: TickSize[]
  draft: TicketDraft
  call?: MarkTag[]
  put?: MarkTag[]
  onStage: (inst: Instrument, side: 'buy' | 'sell') => void
}) {
  const { row } = p
  const { zoom } = p.fit
  const cq = useQuote(row.callStreamer)
  const pq = useQuote(row.putStreamer)
  const half = (call: boolean) => {
    const q = call ? cq : pq
    const inst = optionInstrument(p.chain, p.exp, row, call ? 'C' : 'P')
    const staged = stagedSide(p.draft, inst.symbol)
    const side = call ? p.fit.side : putSide(p.fit.side)
    return (
      <div className={(call ? p.below : p.above) ? 'row itm' : 'row'}>
        {side.map((c) => {
          const text = cellText(c.id, q, { strike: row.strike, call, spot: p.spot, t: p.t, ticks: p.ticks })
          if (c.id !== 'bid' && c.id !== 'ask')
            return (
              <span key={c.id} className="chainCell muted" style={{ width: c.width * zoom, fontSize: pt(12) }}>
                {text}
              </span>
            )
          const act = c.id === 'bid' ? 'sell' : 'buy'
          return (
            <button key={c.id} type="button" className={staged === act ? 'chainCell staged' : 'chainCell'} style={{ width: c.width * zoom, height: CHAIN_ROW * zoom - 1 }} onClick={() => p.onStage(inst, act)} aria-label={`${strikeText(row.strike)} ${call ? 'call' : 'put'} ${c.id} ${text}`} data-testid={`${c.id}-${call ? 'C' : 'P'}-${row.strike}`}>
              {text}
            </button>
          )
        })}
      </div>
    )
  }
  return (
    <div className="chainRow" style={{ height: CHAIN_ROW * zoom, boxSizing: 'border-box' }}>
      {half(true)}
      <div className="chainStrike col" style={{ position: 'relative', width: p.fit.strikeWidth * zoom }}>
        <span>{strikeText(row.strike)}</span>
        {p.call || p.put ? (
          <span className="row" style={{ position: 'absolute', left: 2, right: 2, bottom: 1, justifyContent: 'space-between' }}>
            <TextMark m={p.call} />
            <TextMark m={p.put} />
          </span>
        ) : null}
      </div>
      {half(false)}
    </div>
  )
})

function TextMark({ m }: { m?: MarkTag[] }) {
  if (!m) return <span />
  return (
    <span className="row" style={{ gap: 2 }}>
      {m.map(({ text, tone, order, unconfirmed }, i) => (
        <span key={i} className={`chainMark ${order ? 'chainOrder ' : ''}${tone}`} aria-label={unconfirmed ? `${text} working, unconfirmed` : undefined}>
          {text}
        </span>
      ))}
    </span>
  )
}

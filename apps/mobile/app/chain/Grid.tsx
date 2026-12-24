// The strikes: calls on the left, puts mirrored on the right. The canvas reads
// quotes and the underlying price while it draws, so nothing here renders on a
// tick. Tap a bid to sell, an ask to buy; that stages a leg and nothing else.
import { chainLevels, chainMarks, sigmaLabels, type ChainMark, type ExpirationView } from '@tasty-desk/core/options'
import type { ChainExpiration, ChainStrike, Instrument, OptionChain, TickSize } from '@tasty-desk/core/types'
import * as UI from 'one/ui'
import { Gestures, useGesture } from 'one/gestures'
import { useValue } from 'one/values'
import { memo, useCallback, useEffect, useMemo, useRef } from 'react'
import { useSize } from '../size'
import { spotOf } from '../../lib/analytics'
import { cellText, CHAIN_ROW, coversMark, MARK, priceAway, tagsMeet, type ChainColumnsFit, type SideColumn } from '../../lib/chain'
import { account } from '../../lib/data'
import { px } from '../../lib/format'
import { optionInstrument } from '../../lib/options'
import { freshTick, getQuote, isFresh, quoteTick, useFresh, useQuote } from '../../lib/quotes'
import { useStore } from '../../lib/store'
import type { TicketDraft } from '../../lib/ticket'
import { pt } from '../../lib/textScale'
import { useOrders } from '../../lib/useOrders'
import { CanvasGrid, type GridCell, type GridColumn, type GridGeometry, type SkContext } from '../grid/CanvasGrid'
import { box, dash, rbox, tag, textWidth, pageWidth, label } from '../grid/ink'
import { useOpenAt, type ScrollEvent } from '../grid/openAt'
import { useTaps } from '../grid/taps'
import type { GridPalette } from '../grid/textCache'
import { useGridMode, usePalette } from '../theme'

export interface ChainGridProps {
  chain: OptionChain
  exp: ChainExpiration
  view?: ExpirationView
  rows: ChainStrike[]
  fit: ChainColumnsFit
  marks: Map<string, MarkTag[]>
  /** changes when the chain should open again, on `openStrike` or else at the money */
  openKey: string
  openStrike?: number
  /** room under the last strike for the staged order's bar while it is not there */
  tail: number
  spotSym: string
  draft: TicketDraft
  onStage: (inst: Instrument, side: 'buy' | 'sell') => void
  /** the price left the view, or came back into it */
  onAway: (away: PriceAway) => void
}

/** Which way the price is when it is scrolled out of view. */
export type PriceAway = ReturnType<typeof priceAway>

const stagedSide = (draft: TicketDraft, symbol: string) => draft.legs.find((l) => l.instrument.symbol === symbol)?.side
/** Moves that fall between the same two strikes share a line and are both named. */
const sigmaText = (s: { name: string; other?: string }) => (s.other ? `${s.name} ${s.other}` : s.name)
const strikeText = (k: number) => String(k)

/** Row the at-the-money line runs above (the middle of the list until there is a price), or the strike asked for. */
function openRow(p: ChainGridProps): number {
  const asked = p.openStrike === undefined ? -1 : p.rows.findIndex((r) => r.strike === p.openStrike)
  if (asked >= 0) return asked + 0.5
  return chainLevels(p.rows, spotOf(p.spotSym))?.spot ?? p.rows.length >> 1
}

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

/** Size the heading and both grids for the widest row of call and put tags. */
export function useChainMarks(rows: ChainStrike[]) {
  const a = useStore(account)
  const { working } = useOrders()
  return useMemo(() => {
    const mine = a?.accountNumber ?? a?.selected
    const bySymbol = chainMarks((a?.positions ?? []).filter((x) => !mine || x.accountNumber === mine), working)
    const marks = new Map<string, MarkTag[]>()
    let markWidth = 0
    for (const row of rows) {
      let width = 4 // two points at each edge
      for (const symbol of [row.call, row.put]) {
        const m = bySymbol.get(symbol)
        if (!m) continue
        const tags = tagsFor(m)
        marks.set(symbol, tags)
        // Page type is wider than canvas type. Allow for the border, padding and gap.
        for (const tag of tags) width += pageWidth(tag.text, 9, 700) + 8
      }
      markWidth = Math.max(markWidth, Math.ceil(width))
    }
    return { marks, markWidth }
  }, [a, working, rows])
}

export function ChainGrid(p: ChainGridProps) {
  return useGridMode() === 'canvas' ? <CanvasChain {...p} /> : <TextChain {...p} />
}

/** Says when the price's tag leaves the view, and which way: the strikes' heading then names it. */
function useAway(p: ChainGridProps): (top: number, height: number) => void {
  const props = useRef(p)
  props.current = p
  const at = useRef({ top: 0, height: 0 })
  const said = useRef<PriceAway>(null)
  const look = useCallback(() => {
    const { rows, spotSym, fit, onAway } = props.current
    const { top, height } = at.current
    const line = height ? chainLevels(rows, spotOf(spotSym))?.spot : undefined
    const now = line === undefined ? null : priceAway(line * CHAIN_ROW - top / fit.zoom, height / fit.zoom)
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

type Col = { kind: 'strike' } | { kind: 'cell'; call: boolean; col: SideColumn }

function CanvasChain(p: ChainGridProps) {
  const onView = useAway(p)
  const pal = usePalette()
  const { marks } = p
  const cols = useMemo<Col[]>(
    () => [
      ...p.fit.side.map((col) => ({ kind: 'cell' as const, call: true, col })),
      { kind: 'strike' as const },
      ...[...p.fit.side].reverse().map((col) => ({ kind: 'cell' as const, call: false, col }))
    ],
    [p.fit]
  )
  const columns = useMemo<GridColumn[]>(
    () => cols.map((c, i) => (c.kind === 'strike' ? { id: 'strike', width: p.fit.strikeWidth, align: 'center' } : { id: `${c.call ? 'c' : 'p'}${i}`, width: c.col.width, align: 'right' })),
    [cols, p.fit]
  )
  const signals = useMemo(() => [quoteTick, freshTick], [])
  const live = useFresh(p.spotSym)
  const ticks = p.exp.tickSizes ?? p.chain.tickSizes
  const t = p.view?.t ?? p.exp.t

  const cell = (r: number, ci: number): GridCell | null => {
    const row = p.rows[r]
    const c = cols[ci]
    if (!row || !c) return null
    if (c.kind === 'strike') {
      const marked = marks.has(row.call) || marks.has(row.put)
      return { text: strikeText(row.strike), color: pal.strong, bold: true, bg: pal.panel2, fill: true, dy: marked ? -5 : 0 }
    }
    const spot = spotOf(p.spotSym)
    const sym = c.call ? row.callStreamer : row.putStreamer
    const q = getQuote(sym)
    const itm = spot !== undefined && (c.call ? row.strike < spot : row.strike > spot)
    const text = cellText(c.col.id, q, { strike: row.strike, call: c.call, spot, t, ticks })
    const bg = itm ? pal.itm : undefined
    if (c.col.id !== 'bid' && c.col.id !== 'ask') return { text, color: isFresh(sym) ? pal.muted : pal.stale, bg, fill: true, size: 12 }
    const staged = stagedSide(p.draft, c.call ? row.call : row.put)
    if ((c.col.id === 'bid' && staged === 'sell') || (c.col.id === 'ask' && staged === 'buy')) return { text, color: pal.accent, bg: pal.accentDim, fill: true, bold: true }
    return { text, color: isFresh(sym) ? pal.text : pal.stale, bg, fill: true }
  }

  const overlay = (c: SkContext, g: GridGeometry) => {
    const si = p.fit.side.length
    const sx = g.xs[si]
    const sw = p.fit.strikeWidth
    for (let r = g.first; r < g.last; r++) {
      const row = p.rows[r]
      const cm = marks.get(row.call)
      const pm = marks.get(row.put)
      if (!cm && !pm) continue
      const y = r * g.rowHeight - g.top
      paintMark(c, cm, sx + 2, y + g.rowHeight - MARK.up, 'left', pal)
      paintMark(c, pm, sx + sw - 2, y + g.rowHeight - MARK.up, 'right', pal)
    }
    const spot = spotOf(p.spotSym)
    const levels = chainLevels(p.rows, spot, p.view?.move)
    if (!levels || spot === undefined) return
    const cx = sx + sw / 2
    const y = levels.spot * g.rowHeight - g.top
    // scrolled past the money: the strikes' heading says where it is (useAway), over no strike
    const off = priceAway(y, g.height) !== null
    const tone = isFresh(p.spotSym) ? pal.accent : pal.stale
    // a tag that would cover a position's mark stands beside the strikes instead, the price's on the left
    const marked = (r: number) => !!p.rows[r] && (marks.has(p.rows[r].call) || marks.has(p.rows[r].put))
    const covers = (at: number) => marks.size > 0 && coversMark(at, g.rowHeight, g.top, marked)
    const aside = covers(y)
    if (y >= 0 && y <= g.height) box(c, 0, y - 1.25, g.width, 1.5, tone)
    for (const s of sigmaLabels(levels.sigmas)) {
      const at = s.at * g.rowHeight - g.top - 0.5
      if (at < -8 || at > g.height + 8) continue
      const far = s.name.endsWith('2σ')
      // on the price's own line only the name is needed; beside the price's tag it stands left of the strike column
      if (s.at !== levels.spot) dash(c, 0, at, g.width, false, far ? pal.faint : pal.muted, far ? 2 : 5, 4)
      const out = 7 + textWidth(sigmaText(s), 9.5, 600) / 2
      const meet = !off && tagsMeet(at, y)
      const x = meet && aside ? sx + sw + out : meet || covers(at) ? sx - out : cx
      tag(c, sigmaText(s), x, at, far ? pal.muted : pal.text, pal.panel2, pal.line, 9.5, 600)
    }
    if (off) return
    const text = px(spot)
    const w = Math.min(sw, textWidth(text, 10.5, 700) + 8)
    const x = aside ? sx - 3 - w / 2 : cx
    rbox(c, x - w / 2, y - 7.5, w, 14, 2, tone)
    label(c, text, x, y - 0.5, pal.panel, 10.5, 'center', 700)
  }

  return (
    <CanvasGrid
      rows={p.rows.length}
      zoom={p.fit.zoom}
      rowHeight={CHAIN_ROW}
      columns={columns}
      cell={cell}
      palette={pal}
      signals={signals}
      openAt={{ key: p.openKey, row: openRow(p), live }}
      rowId={(r) => p.rows[r]?.strike ?? r}
      tail={p.tail}
      onView={onView}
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
    rbox(c, x0, y, w, 12, 2, order ? pal.panel2 : pal[tone], order ? pal[tone] : undefined)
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
  const levels = chainLevels(p.rows, spot, p.view?.move)
  const place = useOpenAt({ openAt: { key: p.openKey, row: openRow(p), live }, rows: p.rows.length, rowHeight: rowH, width, height, offset, rowId: (r) => p.rows[r]?.strike ?? r })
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
        <div ref={touches} style={{ height: p.rows.length * rowH + p.tail, position: 'relative' }}>
          {p.rows.map((r) => (
            <ChainRow key={r.call} chain={p.chain} exp={p.exp} row={r} fit={p.fit} below={spot !== undefined && r.strike < spot} above={spot !== undefined && r.strike > spot} spot={spot} t={p.view?.t} ticks={ticks} draft={p.draft} call={marks.get(r.call)} put={marks.get(r.put)} onStage={stage} />
          ))}
          {levels ? <div className="atmLine" style={{ top: levels.spot * rowH - 1 }} data-testid="chain-atm" /> : null}
          {sigmaLabels(levels?.sigmas ?? []).map((s) => (
            <div key={s.at} className={s.at === levels?.spot ? 'sigmaLine sigmaShared' : 'sigmaLine'} style={{ top: s.at * rowH - 1 }}>
              <span className="sigmaTag">{sigmaText(s)}</span>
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
    const side = call ? p.fit.side : [...p.fit.side].reverse()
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
      <div className="chainStrike col" style={{ width: p.fit.strikeWidth * zoom }}>
        <span>{strikeText(row.strike)}</span>
        {p.call || p.put ? (
          <span className="row" style={{ width: '100%', justifyContent: 'space-between', padding: '0 2px', boxSizing: 'border-box' }}>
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

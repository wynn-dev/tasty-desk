// The strikes of one expiration on a canvas: calls left, puts right, strikes in
// the middle with the money line, the expected-move levels and the owner's marks.
// Quotes repaint only the cells whose value changed; React renders it only when
// the strikes, the expiration or the columns change.

import { memo, useLayoutEffect, useRef } from 'react'
import { quoteMid } from '@shared/orders'
import {
  CHAIN_COLUMNS,
  chainLevels,
  extrinsic,
  mid,
  probItm,
  sigmaLabels,
  visibleChainColumns,
  type ChainColumn,
  type ChainColumnId,
  type ChainLevels,
  type ChainMark
} from '@shared/options'
import type { ChainStrike, LinkColor, Quote } from '@shared/types'
import {
  atlasInks,
  COLOR_CELL,
  COLOR_IV,
  COLOR_MUTED,
  COLOR_STRONG,
  COLOR_TEXT,
  drawNumericRight,
  getGridTheme,
  GRID_FLASH_MS,
  headText,
  numericWidth,
  onDensity,
  tryGetNumericAtlas,
  type NumericAtlas
} from '../../components/canvasGrid'
import { bindCanvasPress } from '../../components/canvasPress'
import { atMenuPlace, menuPlace } from '../../components/ContextMenu'
import { fmtExact, fmtInt, fmtPrice } from '../../format'
import { useLook } from '../../look'
import { getQuote, onQuoteFlush, release, retain, subscribeQuote } from '../../store/quotes'
import { noRoom } from '../volsurface/plot'

/** What a wide panel gives the marks and the levels' names on each side of the strikes. */
const GUTTER_WIDE = 84
/** Around the text of spot's tag, both sides together. */
const SPOT_PAD = 6
const MARK_GAP = 2
/** A mark whose number has no room. */
const MARK_CHIP_W = 4
/** The gutter always holds the fullest strike: a leg, a position, a buy and a sell order. The columns never move for a mark. */
const GUTTER_LEAST = MARK_GAP + 4 * (MARK_CHIP_W + MARK_GAP)
/** What the gutter keeps where one more column fits for it: the heading names spot then. */
const GUTTER_LEAN = 36
/** Middle-aligned digits sit high in a font's box: one pixel down centres them in the row. */
/** Half the height of a digit. */
const DIGIT_HALF = 5

export type Right = 'call' | 'put'

export interface ChainGridProps {
  strikes: ChainStrike[]
  /** changes with the expiration: the grid then opens at the money again */
  expKey: string
  link: LinkColor
  spotSym: string | undefined
  /** price for the first frames, before the underlying's quote is in */
  spotHint?: number
  /** σ·√t of this expiration: one standard deviation as a fraction of spot */
  sigma?: number
  /** years to settlement, for the in-the-money probability */
  t?: number
  /** decimals of the option prices */
  decimals: number
  columns: readonly ChainColumnId[]
  marks: ReadonlyMap<string, ChainMark>
  /** signed ratios of the strategy being built, keyed `C185` / `P180` */
  legs?: ReadonlyMap<string, number>
  onPick: (strike: ChainStrike, right: Right, side: 'buy' | 'sell', append: boolean) => void
  onStrike?: (strike: number) => void
  /** a right-click on one side of a strike, on the strike itself (no `right`), or on a heading (no `strike`) */
  onMenu?: (e: MouseEvent, at: { strike?: ChainStrike; right?: Right; column?: ChainColumn }) => void
  /** the columns that fit, whenever that changes */
  onVisible?: (ids: ChainColumnId[]) => void
}

interface Col extends ChainColumn {
  right: Right
  x: number
  w: number
}

interface Mark {
  label: string
  style: 'position' | 'order' | 'leg'
  color: string
}

interface Layout {
  calls: Col[]
  puts: Col[]
  strikeX: number
  strikeW: number
}

/** Column widths by id, the strike column's and that of spot's tag: each as wide as its widest text so far. */
type WidthId = ChainColumnId | 'strike' | 'spot'
type Widths = Map<WidthId, number>
const startWidths = (): Widths => new Map<WidthId, number>([...CHAIN_COLUMNS.map((c) => [c.id, c.width] as const), ['strike', 0], ['spot', 0]])

/** Nothing is squeezed below its text: a panel narrower than `w` scrolls sideways, under the strikes. */
function layoutColumns(panelW: number, chosen: readonly ChainColumnId[], widths: Widths, leanStrike: number, roomyStrike: number, wideStrike: number): Layout & { w: number } {
  const quotes = 2 * (widths.get('bid')! + widths.get('ask')!)
  // What a panel has to spare goes to the strikes first (for marks and the levels' names), then to more columns,
  // and what these leave half to the strikes again, up to `wideStrike`, and half to every column.
  let strikeW = Math.max(widths.get('strike')!, Math.min(roomyStrike, panelW - quotes))
  const w = Math.max(panelW, strikeW + quotes)
  const fit = visibleChainColumns(chosen, Math.floor((w - Math.min(strikeW, leanStrike)) / 2), 0, widths)
  const taken = fit.reduce((sum, c) => sum + c.width, 0)
  strikeW = Math.min(strikeW, w - 2 * taken)
  strikeW += Math.max(0, Math.min(wideStrike - strikeW, (w - strikeW) / 2 - taken))
  const strikeX = Math.floor((w - strikeW) / 2)
  const place = (cols: ChainColumn[], right: Right, from: number, to: number): Col[] => {
    const extra = (to - from - cols.reduce((s, c) => s + c.width, 0)) / cols.length
    let x = from
    return cols.map((c, i) => {
      const x0 = Math.round(x)
      x = i === cols.length - 1 ? to : x + c.width + extra
      return { ...c, right, x: x0, w: Math.round(x) - x0 }
    })
  }
  return {
    calls: place(fit, 'call', 0, strikeX),
    // mirrored around the strike, but bid stays left of ask
    puts: place([...fit.slice(-2), ...fit.slice(0, -2).reverse()], 'put', strikeX + strikeW, w),
    strikeX,
    strikeW,
    w
  }
}

/** A level's name with its ground around it, in the font that is set. */
const nameWidth = (ctx: CanvasRenderingContext2D, name: string) => Math.ceil(ctx.measureText(name).width) + 4

const handleId = (c: Col) => (c.right === 'call' ? 'c' : 'p') + c.id[0].toUpperCase() + c.id.slice(1)

/** The text of a cell, and what it depends on: a cell whose inputs are unchanged is neither formatted nor drawn. */
function cellInput(id: ChainColumnId, q: Quote, spot: number | undefined): number {
  switch (id) {
    case 'oi':
      return q.openInterest ?? NaN
    case 'volume':
      return q.volume ?? NaN
    case 'itm':
      return (q.delta ?? NaN) * 7919 + (q.iv ?? -1)
    case 'extrinsic':
      return (q.bid ?? NaN) * 7919 + (q.ask ?? NaN) + (spot ?? NaN) * 104729
    case 'spread':
    case 'mid':
      return (q.bid ?? NaN) * 7919 + (q.ask ?? NaN)
    default:
      return q[id] ?? NaN
  }
}

/** Fixed decimals, and never a "-0.00". */
const fixed = (v: number | undefined, d: number) => (v === undefined || !Number.isFinite(v) ? '—' : Math.abs(v) < 0.5 / 10 ** d ? (0).toFixed(d) : v.toFixed(d))
/** Whole contracts, so a column compares digit by digit. */
const count = (v: number | undefined) => {
  if (v === undefined || !Number.isFinite(v)) return '—'
  if (v >= 1e6) return fmtInt(v)
  // by hand: volume ticks with every trade, and toLocaleString took a third of the grid's time
  const n = Math.round(v)
  return n < 1000 ? String(n) : `${Math.floor(n / 1000)},${String(n % 1000).padStart(3, '0')}`
}

export const ChainGrid = memo(function ChainGrid(props: ChainGridProps) {
  const { strikes, expKey, spotSym, columns, decimals } = props
  const look = useLook()
  const scrollRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const spacerRef = useRef<HTMLDivElement>(null)
  const live = useRef(props)
  live.current = props
  const redraw = useRef<() => void>(() => {})
  /** where the reader last scrolled to sideways; until then the grid keeps the strikes in view */
  const readerLeft = useRef<number | undefined>(undefined)
  /** only ever wider within one expiration and look, so that nothing moves back and forth as quotes tick */
  const sizes = useRef<{ key: string; widths: Widths }>({ key: '', widths: startWidths() })
  /** where the reader is: kept when the strike window moves, dropped with the expiration */
  const place = useRef<{ expKey: string; moved: boolean; topStrike?: number; offset: number }>({ expKey: '', moved: false, offset: 0 })
  /** Where on the screen the pointer is, while it is over the grid: it stays there when the grid is built anew. */
  const pointer = useRef<{ x: number; y: number } | null>(null)
  /** What the arrow keys are on: the contracts of this call's strike, on the calls (-1), the strike itself or the puts (1). Never a place, as rows move. */
  const keyAt = useRef<{ call: string; side: number } | null>(null)

  // Marks, legs and the σ move only repaint: they never rebuild the grid.
  useLayoutEffect(() => redraw.current(), [props.marks, props.legs, props.sigma, props.t, props.spotHint])

  useLayoutEffect(() => {
    const scrollEl = scrollRef.current
    const canvas = canvasRef.current
    const spacer = spacerRef.current
    if (!scrollEl || !canvas || !spacer || !strikes.length) return
    const ctx = canvas.getContext('2d', { alpha: false })
    if (!ctx) return
    const theme = getGridTheme()
    const { row: ROW_H, padX: PAD_X, padEdge, chainSide: HEAD_SIDE_H, chainHead: HEAD_COL_H } = theme
    const HEADER_H = HEAD_SIDE_H + HEAD_COL_H
    /** where a column's text ends; the last one's is clear of the scroll bar */
    const textEnd = (c: Col) => c.x + c.w - (c.x + c.w >= w ? padEdge : PAD_X)
    /** Marks beside a strike and the levels' names on the lines above and below it clear each other. */
    const TAG_H = Math.min(11, Math.floor(ROW_H / 2))
    const MARK_H = TAG_H
    const TEXT_Y = ROW_H / 2 + 1
    if (place.current.expKey !== expKey) place.current = { expKey, moved: false, offset: 0 }

    const n = strikes.length
    const strikeDecimals = Math.min(5, strikes.reduce((d, s) => Math.max(d, (String(s.strike).split('.')[1] ?? '').length), 0))
    const strikeText = strikes.map((s) => fmtPrice(s.strike, strikeDecimals))
    ctx.font = theme.fontBold
    const strikeTextW = strikeText.map((s) => ctx.measureText(s).width)
    const widestStrike = Math.ceil(Math.max(...strikeTextW))

    const sizeKey = `${look} ${expKey}`
    if (sizes.current.key !== sizeKey) sizes.current = { key: sizeKey, widths: startWidths() }
    const widths = sizes.current.widths
    /** With every digit as wide as a 0: the text can tick without changing its width. */
    const textWidth = (font: string, s: string) => {
      ctx.font = font
      return ctx.measureText(s.replace(/\d/g, '0')).width
    }
    const widen = (id: WidthId, width: number) => {
      if (width <= widths.get(id)!) return
      widths.set(id, Math.ceil(width))
      grew = true
      schedule()
    }
    /** The quote columns hold the highest price of all the strikes, in view or not. */
    let highest = -1
    const widenQuotes = (price: number) => {
      if (!(price > highest)) return
      highest = price
      const width = textWidth(theme.font, fmtPrice(price, decimals)) + 2 * PAD_X
      // up to a pixel a digit more, for the drawn sheet of digits
      widen('bid', width + 2)
      widen('ask', width + 2)
    }

    // Flashes: [call bid, call ask, put bid, put ask] per row
    const flashPrev = new Float64Array(n * 4).fill(NaN)
    const flashDir = new Int8Array(n * 4)
    const flashExp = new Float64Array(n * 4)
    // What each cell shows, call columns first, then put columns
    let slots = 0
    let drawnInput = new Float64Array(0)
    let drawnText: string[] = []
    let drawnFlash = new Int8Array(0)
    /** rows to look at again: 1 calls, 2 puts, 4 whole row, 8 its strike and the line under it */
    const dirty = new Uint8Array(n)
    let anyDirty = false
    let fullDirty = true

    /** the panel's width; the grid is wider (and scrolls) when that is too little for the quotes */
    let panelW = 0
    /** the size the last layout ended with */
    let seen = ''
    /** a whole row, and the strikes with a quote beside them: with less, the grid says so instead */
    let roomy = true
    let w = 0
    let h = 0
    let dpr = 0
    let atlas: NumericAtlas | null = null
    let layout: Layout = { calls: [], puts: [], strikeX: 0, strikeW: 0 }
    let gutter = 0
    let grew = false
    let headDirty = false
    let visibleKey = ''
    let scrollTop = scrollEl.scrollTop
    let scrolledTo = scrollEl.scrollLeft
    /** what is drawn at the left edge: `scrolledTo`, on a whole column */
    let scrollLeft = 0
    let spot: number | undefined
    let spotText = ''
    let levels: ChainLevels | undefined
    let hoverRow = -1
    let hoverCol: Col | null = null
    let maxOi = 0
    let raf = 0
    /** the rows have a new place that is not on the screen yet: a press now is meant for what was there */
    let moving = false
    let flashTimer: number | null = null
    let destroyed = false

    /** Rows are drawn whole from the heading down, wherever the scroll stops. */
    const firstRow = () => Math.max(0, Math.round(scrollTop / ROW_H))
    const lastRow = () => Math.min(n - 1, firstRow() + Math.ceil((h - HEADER_H) / ROW_H) - 1)
    const rowY = (r: number) => HEADER_H + (r - firstRow()) * ROW_H
    /** The strikes stay in view: at the edge of the panel, over the quotes, when their place is beyond it. */
    const strikeLeft = () => Math.max(scrollLeft, Math.min(layout.strikeX, scrollLeft + panelW - layout.strikeW))
    const schedule = () => {
      if (!raf && !destroyed) raf = requestAnimationFrame(show)
    }
    /** Paint within a frame: what is painted is what the reader sees next. */
    const show = () => {
      paint()
      moving = false
    }
    const touch = (r: number, bits: number) => {
      if (r < 0) return
      dirty[r] |= bits
      anyDirty = true
      schedule()
    }

    // ---- flashes ----
    const armFlashTimer = () => {
      if (flashTimer !== null) return
      let soonest = Infinity
      for (let i = 0; i < flashExp.length; i++) if (flashDir[i] !== 0 && flashExp[i] < soonest) soonest = flashExp[i]
      if (soonest === Infinity) return
      flashTimer = window.setTimeout(sweepFlashes, Math.max(120, soonest - performance.now()))
    }
    const sweepFlashes = () => {
      if (flashTimer !== null) clearTimeout(flashTimer)
      flashTimer = null
      const now = performance.now()
      let active = false
      for (let i = 0; i < flashDir.length; i++) {
        if (flashDir[i] === 0) continue
        if (now >= flashExp[i]) {
          flashDir[i] = 0
          touch(i >> 2, (i & 3) < 2 ? 1 : 2)
        } else active = true
      }
      if (active) armFlashTimer()
    }
    const flash = (i: number, v: number | undefined, now: number) => {
      const prev = flashPrev[i]
      const cur = v ?? NaN
      flashPrev[i] = cur
      if (now && prev === prev && cur === cur && cur !== prev) {
        flashDir[i] = cur > prev ? 1 : -1
        flashExp[i] = now + GRID_FLASH_MS
        armFlashTimer()
      }
    }

    // ---- levels ----
    /** A level moved from one line to another: repaint the rows it passed, and no more. */
    const passed = (from: number, to: number, bits: number) => {
      for (let r = Math.max(0, Math.min(from, to) - 1); r <= Math.min(n - 1, Math.max(from, to)); r++) touch(r, bits)
    }
    const readLevels = () => {
      const p = live.current
      const was = levels
      const wasOff = spotOff()
      const wasSpot = spot
      spot = quoteMid(getQuote(spotSym)) ?? p.spotHint
      const text = spot === undefined ? '' : fmtPrice(spot)
      levels = chainLevels(strikes, spot, spot !== undefined && p.sigma ? spot * p.sigma : undefined)
      const textMoved = text !== spotText
      if (text.length > spotText.length) {
        widen('strike', textWidth(theme.fontSub, `▲ ${text}`) + SPOT_PAD)
        widen('spot', textWidth(theme.fontSub, text) + SPOT_PAD)
      }
      spotText = text
      if (!levels && !was) return
      if (!levels || !was || levels.sigmas.map((s) => s.sigma).join() !== was.sigmas.map((s) => s.sigma).join() || spotOff() !== wasOff) {
        fullDirty = true
        schedule()
      } else {
        if (levels.spot !== was.spot || levels.atm !== was.atm) passed(was.spot, levels.spot, 4)
        if (textMoved) {
          if (spotInHead()) headDirty = true
          else passed(levels.spot, levels.spot, 8)
          schedule()
        }
        levels.sigmas.forEach((s, i) => {
          const o = was.sigmas[i]
          if (s.at !== o.at) passed(o.at, s.at, 4)
          else if (sigmaText(s.price) !== sigmaText(o.price)) passed(s.at, s.at, 8)
        })
      }
      // Time value is measured from spot: look at those cells again, whatever their own quotes do.
      if (spot !== wasSpot && layout.calls.some((c) => c.id === 'extrinsic')) for (let r = firstRow(); r <= lastRow(); r++) touch(r, 3)
      // Follow the money only once it nears the edge, and never under the pointer once the grid has opened at it.
      if (levels && ((!pointer.current && keyed() < 0) || !was) && levels.spot !== was?.spot) {
        const y = rowY(levels.spot) - HEADER_H
        const body = h - HEADER_H
        if (y < body * 0.25 || y > body * 0.75) centre()
      }
    }
    const sigmaText = (price: number) => fmtPrice(price, strikeDecimals)

    /** Open at the money, and stay there until the reader scrolls. */
    const centre = (force = false) => {
      if (force) place.current.moved = false
      if (place.current.moved || !levels || !roomy) return
      const was = firstRow()
      scrollEl.scrollTop = ROW_H * Math.round(levels.spot - (h - HEADER_H) / 2 / ROW_H)
      scrollTop = scrollEl.scrollTop
      if (firstRow() !== was) moving = true
      fullDirty = true
      schedule()
    }

    // ---- drawing ----
    const text = (s: string, x: number, y: number, font: string, color: string, align: CanvasTextAlign = 'center') => {
      ctx.font = font
      ctx.fillStyle = color
      ctx.textAlign = align
      ctx.textBaseline = 'middle'
      ctx.fillText(s, x, y)
    }

    /** A number is shown whole or not at all: a cut one reads as another number. */
    const beside = (x0: number, x1: number) => x0 >= scrollLeft && x1 <= scrollLeft + panelW && (x1 <= strikeLeft() || x0 >= strikeLeft() + layout.strikeW)
    const above = (rowTop: number) => rowTop + TEXT_Y + DIGIT_HALF <= h
    const drawHeader = () => {
      const { calls, puts, strikeW } = layout
      const strikeX = strikeLeft()
      ctx.fillStyle = theme.headBg
      ctx.fillRect(0, 0, w, HEADER_H)
      if (theme.colLine) {
        ctx.fillStyle = theme.headLine
        for (const c of [...calls, ...puts]) ctx.fillRect(c.x + c.w - 1, HEAD_SIDE_H, 1, HEAD_COL_H)
        ctx.fillRect(0, HEAD_SIDE_H, w, 1)
      }
      ctx.fillStyle = theme.strikeHead
      ctx.fillRect(strikeX, 0, strikeW, HEADER_H)
      const sideY = HEAD_SIDE_H / 2 + 1
      // over what is in view of each side
      const side = (name: string, x0: number, x1: number) => {
        if (x1 - x0 >= textWidth(theme.fontSub, name)) text(headText(theme, name), (x0 + x1) / 2, sideY, theme.fontSub, theme.headInk)
      }
      side('CALLS', scrollLeft, strikeX)
      side('PUTS', strikeX + strikeW, scrollLeft + panelW)
      const colY = HEAD_SIDE_H + HEAD_COL_H / 2 - 1
      text(headText(theme, 'STRIKE'), strikeX + strikeW / 2, colY, theme.fontSub, theme.headInk)
      for (const c of [...calls, ...puts]) {
        const label = headText(theme, c.label)
        const lw = textWidth(theme.fontSub, label)
        const x = theme.headCenter ? c.x + (c.w + lw) / 2 : textEnd(c)
        if (beside(x - lw, x)) text(label, x, colY, theme.fontSub, theme.headInk, 'right')
      }
      ctx.fillStyle = theme.headLine
      ctx.fillRect(0, HEADER_H - 1, w, 1)
      const off = spotOff()
      if (spotInHead()) text(`${off < 0 ? '▲ ' : off > 0 ? '▼ ' : ''}${spotText}`, strikeX + strikeW / 2, sideY, theme.fontSub, theme.strikeAtm)
    }

    const isItm = (r: number, right: Right) => !!levels && (right === 'call' ? r < levels.spot : r >= levels.spot)
    const legOf = (r: number, right: Right) => live.current.legs?.get((right === 'call' ? 'C' : 'P') + strikes[r].strike) ?? 0

    /** Ground of one side of a row (or of one of its cells): moneyness, a leg being built, the pointer. */
    const drawGround = (r: number, right: Right, x: number, y: number, cw: number, own = '') => {
      ctx.fillStyle = own || (r & 1 && theme.zebra) || theme.panel
      ctx.fillRect(x, y, cw, ROW_H - 1)
      if (!own && isItm(r, right)) {
        ctx.fillStyle = theme.itm
        ctx.fillRect(x, y, cw, ROW_H - 1)
      }
      const leg = legOf(r, right)
      if (leg) {
        ctx.globalAlpha = theme.legTint
        ctx.fillStyle = leg > 0 ? theme.buy : theme.sell
        ctx.fillRect(x, y, cw, ROW_H - 1)
        ctx.globalAlpha = 1
      }
      if (hoverRow === r) {
        ctx.fillStyle = theme.hover
        ctx.fillRect(x, y, cw, ROW_H - 1)
      }
    }

    const cellText = (c: Col, q: Quote, strike: number): string => {
      switch (c.id) {
        case 'bid':
        case 'ask':
          return fmtPrice(q[c.id], decimals)
        case 'mid':
          return fmtPrice(mid(q.bid, q.ask), decimals + (decimals === 2 ? 1 : 0))
        case 'spread':
          return q.bid !== undefined && q.ask !== undefined ? fmtPrice(q.ask - q.bid, decimals) : '—'
        case 'extrinsic':
          return fmtPrice(extrinsic(mid(q.bid, q.ask), strike, spot, c.right === 'call'), decimals)
        case 'oi':
          return count(q.openInterest)
        case 'volume':
          return count(q.volume)
        case 'iv':
          return fixed(q.iv === undefined ? undefined : q.iv * 100, 1)
        case 'itm': {
          const p = probItm(q.delta, q.iv, live.current.t, c.right === 'call')
          return fixed(p === undefined ? undefined : p * 100, 0)
        }
        case 'gamma':
          return fixed(q.gamma, 4)
        default:
          return fixed(q[c.id], 2)
      }
    }

    const NO_QUOTE: Quote = {}
    const drawSide = (r: number, y: number, right: Right, full: boolean) => {
      const cols = right === 'call' ? layout.calls : layout.puts
      const s = strikes[r]
      const q = getQuote(right === 'call' ? s.callStreamer : s.putStreamer) ?? NO_QUOTE
      const base = r * slots + (right === 'call' ? 0 : layout.calls.length)
      if (full) drawGround(r, right, cols[0].x, y, cols[cols.length - 1].x + cols[cols.length - 1].w - cols[0].x)
      const a = atlas ?? (atlas = tryGetNumericAtlas(dpr, theme))
      for (let i = 0; i < cols.length; i++) {
        const c = cols[i]
        const at = base + i
        const priced = c.id === 'bid' || c.id === 'ask'
        const dir = priced ? flashDir[r * 4 + (right === 'call' ? 0 : 2) + (c.id === 'bid' ? 0 : 1)] : 0
        const input = cellInput(c.id, q, spot)
        if (!full && dir === drawnFlash[at] && (input === drawnInput[at] || (input !== input && drawnInput[at] !== drawnInput[at]))) continue
        drawnInput[at] = input
        const value = cellText(c, q, s.strike)
        const tw = (a && numericWidth(a, value)) ?? textWidth(theme.font, value)
        widen(c.id, tw + 2 * PAD_X)
        const x = textEnd(c)
        const txt = above(y) && beside(x - tw, x) ? value : ''
        if (!full && dir === drawnFlash[at] && txt === drawnText[at]) continue
        drawnText[at] = txt
        drawnFlash[at] = dir
        const own = c.id === 'bid' ? theme.bidBg : c.id === 'ask' ? theme.askBg : ''
        if (!full || own) drawGround(r, right, c.x, y, c.w, own)
        if (theme.colLine) {
          ctx.fillStyle = theme.colLine
          ctx.fillRect(c.x + c.w - 1, y, 1, ROW_H - 1)
        }
        if (!txt) continue
        if (dir) {
          ctx.fillStyle = dir > 0 ? theme.upFlash : theme.downFlash
          ctx.fillRect(c.x, y, c.w, ROW_H - 1)
        }
        if (c.id === 'oi' && q.openInterest && maxOi > 0) {
          // open interest against the busiest strike of the window, growing out from the strikes
          const bar = Math.round((c.w - 4) * Math.min(1, q.openInterest / maxOi))
          ctx.fillStyle = theme.oiBar
          ctx.fillRect(right === 'call' ? c.x + c.w - bar : c.x, y + 3, bar, ROW_H - 7)
        }
        if (hoverRow === r && hoverCol === c && priced) {
          ctx.strokeStyle = c.id === 'bid' ? theme.sell : theme.buy
          ctx.lineWidth = 1
          ctx.strokeRect(c.x + 0.5, y + 0.5, c.w - 1, ROW_H - 2)
        }
        const ink = dir && theme.flashInk ? COLOR_CELL : priced ? COLOR_STRONG : c.group === 'activity' || c.id === 'spread' ? COLOR_MUTED : c.id === 'iv' ? COLOR_IV : COLOR_TEXT
        if (a && drawNumericRight(ctx, a, txt, ink, x, y + TEXT_Y)) continue
        text(txt, x, y + TEXT_Y, theme.font, atlasInks(theme)[ink], 'right')
      }
    }

    /** What stands beside a strike, from the strike outwards. */
    const marksOf = (r: number, right: Right): Mark[] => {
      const out: Mark[] = []
      const mark = live.current.marks.get(right === 'call' ? strikes[r].call : strikes[r].put)
      const leg = legOf(r, right)
      if (leg) out.push({ label: (leg > 0 ? '+' : '−') + Math.abs(leg), style: 'leg', color: leg > 0 ? theme.buy : theme.sell })
      if (!mark) return out
      if (mark.quantity) out.push({ label: (mark.quantity > 0 ? '+' : '−') + fmtInt(Math.abs(mark.quantity)), style: 'position', color: mark.stale ? theme.muted : mark.quantity > 0 ? theme.up : theme.down })
      for (const side of ['buy', 'sell'] as const) {
        const q = mark.orders.reduce((sum, o) => sum + (o.side === side ? o.quantity : 0), 0)
        if (!q) continue
        const unconfirmed = mark.orders.some((o) => o.side === side && o.unconfirmed)
        out.push({
          label: (side === 'buy' ? 'B' : 'S') + fmtInt(q) + (unconfirmed ? '?' : ''),
          style: 'order',
          color: unconfirmed ? theme.muted : side === 'buy' ? theme.buy : theme.sell
        })
      }
      return out
    }
    const markWidth = (label: string) => Math.max(16, Math.ceil(textWidth(theme.fontSub, label)) + 4)
    ctx.font = theme.fontSub
    /** what the levels' names on one line take in a gutter: how much depends on the system's font */
    const nameRoom = Math.max(...['+1 +2σ', '−2 −1σ', '±1 ±2σ'].map((name) => nameWidth(ctx, name)))
    /** a position and an order, or a leg being built */
    const twoMarks = MARK_GAP + 2 * (Math.max(...['+8', '−8', 'B8', 'S8'].map(markWidth)) + MARK_GAP)

    /** The marks of one side of a strike: those that don't fit the gutter with their number stand there without it. */
    const drawMarks = (r: number, y: number, right: Right) => {
      const strikeX = strikeLeft()
      const y0 = y + (ROW_H - 1 - MARK_H) / 2
      /** the inner edge of the next mark, from the strike's digits */
      let at = MARK_GAP
      const marks = marksOf(r, right)
      // closer together where the narrowest panel has less than room for four
      const step = Math.max(1, Math.min(MARK_CHIP_W + MARK_GAP, Math.floor((gutter - MARK_GAP) / marks.length)))
      const chip = Math.max(1, step - MARK_GAP)
      marks.forEach(({ label, style, color }, i, all) => {
        const rest = (all.length - 1 - i) * step
        const full = markWidth(label)
        const whole = at + full + MARK_GAP + rest <= gutter
        const mw = whole ? full : chip
        const x0 = right === 'call' ? strikeX + gutter - at - mw : strikeX + layout.strikeW - gutter + at
        // Where the strikes have a ground of their own, a tint or an outline alone would not be read on it.
        const solid = !!theme.upCell
        if (theme.markBg && style !== 'leg') {
          ctx.fillStyle = theme.markBg
          ctx.fillRect(x0, y0, mw, MARK_H)
        }
        if (style === 'order') {
          ctx.strokeStyle = color
          ctx.lineWidth = 1
          ctx.strokeRect(x0 + 0.5, y0 + 0.5, mw - 1, MARK_H - 1)
        } else {
          ctx.globalAlpha = style === 'leg' || !whole || solid ? 1 : theme.markTint
          ctx.fillStyle = !solid || style === 'leg' || color === theme.muted ? color : color === theme.up ? theme.upCell : theme.downCell
          ctx.fillRect(x0, y0, mw, MARK_H)
          ctx.globalAlpha = 1
        }
        if (whole) text(label, x0 + mw / 2, y0 + MARK_H / 2 + 0.5, theme.fontSub, style === 'leg' || (style === 'position' && solid && color === theme.muted) ? theme.tagInk : style === 'position' && solid ? theme.cellInk : color)
        at += whole ? full + MARK_GAP : step
      })
    }

    const drawStrikeCell = (r: number, y: number) => {
      const { strikeW } = layout
      const strikeX = strikeLeft()
      const s = strikes[r]
      ctx.fillStyle = theme.strikeBg
      ctx.fillRect(strikeX, y, strikeW, ROW_H - 1)
      // The expected-move band: lighter inside 1σ, a step darker out to 2σ.
      const m = (spot ?? 0) * (live.current.sigma ?? 0)
      if (m > 0) {
        const d = Math.abs(s.strike - spot!)
        if (d <= 2 * m) {
          ctx.fillStyle = d <= m ? theme.band1 : theme.band2
          ctx.fillRect(strikeX, y, strikeW, ROW_H - 1)
        }
      }
      if (hoverRow === r) {
        ctx.fillStyle = theme.hover
        ctx.fillRect(strikeX, y, strikeW, ROW_H - 1)
      }
      if (above(y)) text(strikeText[r], strikeX + strikeW / 2, y + TEXT_Y, theme.fontBold, levels?.atm === r ? theme.strikeAtm : theme.strikeInk)
      drawMarks(r, y, 'call')
      drawMarks(r, y, 'put')
    }

    const drawRowBorder = (r: number, y: number) => {
      ctx.fillStyle = theme.rowBorder
      ctx.fillRect(0, y + ROW_H - 1, w, 1)
      if (!levels) return
      const line = y + ROW_H - 1
      if (levels.spot === r + 1 && levels.spot < n) {
        ctx.fillStyle = theme.accent
        ctx.fillRect(0, line, w, 1)
        return
      }
      const s = levels.sigmas.find((x) => x.at === r + 1)
      if (!s) return
      ctx.fillStyle = theme.level
      const [on, step] = Math.abs(s.sigma) === 1 ? [5, 9] : [2, 6]
      for (let x = 0; x < w; x += step) ctx.fillRect(x, line, on, 1)
    }

    /** Spot on its line, in the gutter beside the strikes, where it covers none of them. */
    const drawSpot = () => {
      const tw = widths.get('spot')!
      const x = Math.round(strikeLeft() + layout.strikeW - gutter / 2 - tw / 2)
      const y0 = Math.round(rowY(levels!.spot) - 0.5 - TAG_H / 2)
      ctx.fillStyle = theme.accent
      ctx.fillRect(x, y0, tw, TAG_H)
      text(spotText, x + tw / 2, y0 + TAG_H / 2 + 0.5, theme.fontSub, theme.tagInk)
    }
    /** Names a level on its line, in the gutters: the strikes above and below stay readable. */
    const levelTag = (left: string, right: string, y: number) => {
      const strikeX = strikeLeft()
      const y0 = Math.round(y - TAG_H / 2)
      const put = (label: string, x: number) => {
        ctx.font = theme.fontSub
        const tw = nameWidth(ctx, label)
        if (tw > gutter) return
        ctx.fillStyle = theme.levelBg
        ctx.fillRect(Math.round(x - tw / 2), y0, tw, TAG_H)
        text(label, x, y0 + TAG_H / 2 + 0.5, theme.fontSub, theme.levelInk)
      }
      put(left, strikeX + gutter / 2)
      if (right) put(right, strikeX + layout.strikeW - gutter / 2)
    }

    /** Spot's line, with its tag, is scrolled out of sight: which way it is. */
    const spotOff = () => {
      if (!levels || !spotText) return 0
      const y = rowY(levels.spot) - HEADER_H
      return y < TAG_H / 2 + 1 ? -1 : y > h - HEADER_H - TAG_H / 2 ? 1 : 0
    }
    /** Its line out of view, or the gutter too narrow for its tag: spot is named over the strikes. */
    const spotInHead = () => !!levels && !!spotText && (spotOff() !== 0 || gutter < Math.max(widths.get('spot')!, nameRoom))

    const drawTags = () => {
      if (!levels) return
      const spotAt = spotInHead() || !spotText ? -1 : levels.spot
      if (spotAt >= 0) drawSpot()
      for (const l of sigmaLabels(levels.sigmas)) {
        const y = rowY(l.at) - 0.5
        if (y < HEADER_H + TAG_H / 2 || y > h - TAG_H / 2) continue
        // Spot has the right side of its line: the levels there are named together on the left.
        if (l.at === spotAt) levelTag(l.other ? `${l.name.slice(0, -1)} ${l.other}` : l.name, '', y)
        else levelTag(l.name, l.other ?? (l.price === undefined ? '' : sigmaText(l.price)), y)
      }
    }

    const drawRow = (r: number, bits: number) => {
      const y = rowY(r)
      const full = (bits & 4) !== 0
      if (full || bits & 1) drawSide(r, y, 'call', full)
      if (full || bits & 2) drawSide(r, y, 'put', full)
      if (bits & 12 || strikeLeft() !== layout.strikeX) {
        drawStrikeCell(r, y)
        drawRowBorder(r, y)
      }
    }

    const paint = () => {
      cancelAnimationFrame(raf)
      raf = 0
      if (destroyed || w <= 0) return
      if (grew) relayout()
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      if (!roomy) {
        ctx.fillStyle = theme.panel
        ctx.fillRect(0, 0, panelW, h)
        noRoom(ctx, panelW, h)
        lookAt()
        return
      }
      const first = firstRow()
      const last = lastRow()
      ctx.translate(-scrollLeft, 0)
      ctx.save()
      ctx.beginPath()
      ctx.rect(0, HEADER_H, w, h - HEADER_H)
      ctx.clip()
      if (fullDirty) {
        ctx.fillStyle = theme.panel
        ctx.fillRect(0, HEADER_H, w, h - HEADER_H)
        for (let r = first; r <= last; r++) drawRow(r, 4)
        drawTags()
        ctx.restore()
        drawHeader()
      } else {
        let tags = false
        if (anyDirty)
          for (let r = first; r <= last; r++) {
            if (!dirty[r]) continue
            drawRow(r, dirty[r])
            if (dirty[r] & 12 || strikeLeft() !== layout.strikeX) tags = true
          }
        if (tags) drawTags()
        ctx.restore()
        if (headDirty) drawHeader()
      }
      if (anyDirty) dirty.fill(0)
      fullDirty = anyDirty = headDirty = false
      // A text wider than its column so far: once more with room for it, before anyone sees this.
      if (grew) return paint()
      // The pointer may be over something else now: its highlight follows in the same frame.
      lookAt()
      if (anyDirty) paint()
    }

    // ---- size, scroll, pointer ----
    /** Sideways too the grid stops on whole columns: a call at the left edge, or a put at the right one. */
    const readLeft = () => {
      scrolledTo = scrollEl.scrollLeft
      const stops = [...layout.calls.map((c) => c.x), ...layout.puts.map((c) => c.x + c.w - panelW)].filter((x) => x >= 0 && x <= w - panelW)
      const near = stops.reduce((a, b) => (Math.abs(b - scrolledTo) < Math.abs(a - scrolledTo) ? b : a), 0)
      // on a pixel of the screen, so that the digits stay sharp
      scrollLeft = Math.round(near * dpr) / dpr
    }
    const relayout = () => {
      grew = false
      if (raf) cancelAnimationFrame(raf)
      raf = 0
      const [wasH, wasRoomy] = [h, roomy]
      panelW = Math.max(1, scrollEl.clientWidth)
      dpr = window.devicePixelRatio || 1
      atlas = tryGetNumericAtlas(dpr, theme)
      // the narrowest strike column: its text and room for marks, or spot over it
      // (less for the marks before there is none for a price)
      const marksRoom = Math.max(PAD_X, Math.min(GUTTER_LEAST, Math.floor((panelW - widths.get('ask')! - widestStrike) / 2)))
      const least = Math.max(widths.get('strike')!, widestStrike + 2 * marksRoom)
      const spare = Math.ceil(Math.max(nameRoom, twoMarks, widths.get('spot')!))
      ;({ w, ...layout } = layoutColumns(panelW, live.current.columns, new Map(widths).set('strike', least), Math.max(least, widestStrike + 2 * GUTTER_LEAN), widestStrike + 2 * spare, widestStrike + 2 * GUTTER_WIDE))
      gutter = Math.floor((layout.strikeW - widestStrike) / 2)
      // Measured with the grid in it: a scrollbar under the columns takes some of the height,
      // but not one that only the canvas's own old width needs.
      scrollEl.style.overflow = ''
      canvas.style.width = `${panelW}px`
      spacer.style.width = w > panelW ? `${w}px` : ''
      h = scrollEl.clientHeight
      roomy = panelW >= least + widths.get('ask')! && h >= HEADER_H + ROW_H
      if (!roomy) {
        scrollEl.style.overflow = 'hidden'
        h = scrollEl.clientHeight
      }
      // The scroll ends on a whole row too.
      spacer.style.height = `${HEADER_H + n * ROW_H + (Math.max(0, h - HEADER_H) % ROW_H)}px`
      seen = `${scrollEl.clientWidth}x${scrollEl.clientHeight}`
      const [pw, ph] = [Math.round(panelW * dpr), Math.round(h * dpr)]
      if (canvas.width !== pw || canvas.height !== ph) {
        canvas.width = pw
        canvas.height = ph
      }
      canvas.style.height = `${h}px`
      // Open with the strikes and the calls beside them in view, and stay where the reader scrolls to.
      scrollEl.scrollLeft = readerLeft.current ?? layout.calls.find((c) => layout.strikeX + layout.strikeW - c.x <= panelW)?.x ?? 0
      // read back: the browser keeps it within the grid
      readLeft()
      slots = layout.calls.length + layout.puts.length
      drawnInput = new Float64Array(n * slots).fill(NaN)
      drawnText = new Array<string>(n * slots)
      drawnFlash = new Int8Array(n * slots)
      hoverRow = -1
      hoverCol = null
      const key = layout.calls.map((c) => c.id).join()
      if (key !== visibleKey) {
        visibleKey = key
        live.current.onVisible?.(layout.calls.map((c) => c.id))
      }
      if (h !== wasH || roomy !== wasRoomy) centre()
      fullDirty = true
      schedule()
    }
    const resized = () => `${scrollEl.clientWidth}x${scrollEl.clientHeight}` !== seen
    const still = () => !moving && !resized()
    /** A new size empties the canvas: it is painted in the same frame, or the reader sees no prices and clicks on none. */
    const resize = () => {
      if (!resized() && dpr === (window.devicePixelRatio || 1)) return
      relayout()
      keepPlace()
      show()
    }
    /**
     * Put the strikes a reader scrolled to back where they were, as far as the grid scrolls now: the browser has moved
     * the rows when a grid at the bottom grew or came back from behind another tab, or the strike window itself moved.
     */
    const keepPlace = () => {
      const { moved, topStrike, offset } = place.current
      if (!moved || topStrike === undefined) return
      const r = strikes.findIndex((s) => s.strike >= topStrike)
      scrollEl.scrollTop = (r < 0 ? 0 : r) * ROW_H + offset
      scrollTop = scrollEl.scrollTop
    }

    const onScroll = () => {
      // Whatever the grid did itself is in `scrolledTo` already.
      if (Math.abs(scrollEl.scrollLeft - scrolledTo) >= 1) {
        const was = scrollLeft
        readLeft()
        readerLeft.current = scrolledTo
        if (scrollLeft !== was) {
          fullDirty = true
          schedule()
        }
      }
      if (Math.abs(scrollEl.scrollTop - scrollTop) < 1) return
      const was = firstRow()
      scrollTop = scrollEl.scrollTop
      const r = firstRow()
      place.current = { expKey, moved: true, topStrike: strikes[r]?.strike, offset: scrollTop - r * ROW_H }
      // scrolled away from the mark: the keys go on from what is in view
      const marked = keyRow()
      if (marked < r || marked >= r + rowsShown()) keyAt.current = null
      if (r === was) return
      fullDirty = true
      schedule()
    }

    /** The row of the marked strike now. One that is no longer here has no mark. */
    const keyRow = () => {
      const r = keyAt.current ? strikes.findIndex((s) => s.call === keyAt.current!.call) : -1
      if (r < 0) keyAt.current = null
      return r
    }
    /** The same, while the keys are the grid's. */
    const keyed = () => (document.activeElement === scrollEl ? keyRow() : -1)
    const keyPoint = () => {
      const box = canvas.getBoundingClientRect()
      return { x: box.left + strikeLeft() - scrollLeft + layout.strikeW / 2 + keyAt.current!.side * (layout.strikeW / 2 + 8), y: box.top + rowY(keyRow()) + ROW_H / 2 }
    }

    const NOTHING = { r: -1, col: null, strike: false, head: null, spot: false }
    /** What is marked by the keys, or else under the pointer, by where it was last: all that is shown of it and done with it comes from here. */
    const hit = (): { r: number; col: Col | null; strike: boolean; head: Col | null; spot: boolean } => {
      const marked = keyed()
      const at = marked < 0 ? pointer.current : keyPoint()
      if (!roomy || !at || (marked >= 0 && (marked < firstRow() || marked > lastRow()))) return NOTHING
      const box = canvas.getBoundingClientRect()
      const x = at.x - box.left + scrollLeft
      const y = at.y - box.top
      if (x < scrollLeft || x >= scrollLeft + panelW || y < 0 || y >= h) return NOTHING
      const { calls, puts, strikeW } = layout
      const strike = x >= strikeLeft() && x < strikeLeft() + strikeW
      const cols = [...calls, ...puts]
      const i = strike ? -1 : cols.findIndex((c) => x >= c.x && x < c.x + c.w)
      const col = cols[i] ?? null
      if (y < HEADER_H) return { r: -1, col: null, strike, head: col, spot: strike && spotOff() !== 0 }
      const r = firstRow() + Math.floor((y - HEADER_H) / ROW_H)
      return r < 0 || r >= n ? NOTHING : { r, col: col && drawnText[r * slots + i] ? col : null, strike: strike && above(rowY(r)), head: null, spot: false }
    }

    const isPrice = (c: Col | null): c is Col => c?.id === 'bid' || c?.id === 'ask'
    const describe = (r: number): string => {
      const out: string[] = []
      for (const right of ['call', 'put'] as const) {
        const m = live.current.marks.get(right === 'call' ? strikes[r].call : strikes[r].put)
        if (m?.quantity) out.push(`${m.quantity > 0 ? 'Long' : 'Short'} ${Math.abs(m.quantity)} ${right}, opened at ${fmtExact(m.averageOpenPrice)}${m.stale ? ' (not current: being read again)' : ''}`)
        for (const o of m?.orders ?? [])
          out.push(`${o.side === 'buy' ? 'Buy' : 'Sell'} ${o.quantity} ${right}, ${o.type}${o.price ? ` ${fmtExact(o.price)}` : ''} ${o.tif}${o.legs > 1 ? `, ${o.legs}-leg order` : ''} (${o.status})`)
      }
      return out.join('\n')
    }

    /** Shows what is under the pointer. Runs when the pointer moves and after every paint, as the grid moves too. */
    const lookAt = () => {
      const at = hit()
      const cell = isPrice(at.col)
      canvas.style.cursor = cell || at.spot || (at.strike && at.r >= 0 && live.current.onStrike) ? 'pointer' : ''
      const title = at.spot
        ? 'Back to the money'
        : at.head
          ? at.head.name
          : cell
            ? `${at.col!.id === 'bid' ? 'Sell' : 'Buy'} ${at.col!.right} (shift: add leg)`
            : at.strike && at.r >= 0
              ? describe(at.r)
              : ''
      if (canvas.title !== title) canvas.title = title
      const col = cell ? at.col : null
      if (at.r === hoverRow && col === hoverCol) return at
      const prev = hoverRow
      hoverRow = at.r
      hoverCol = col
      touch(prev, 4)
      touch(hoverRow, 4)
      return at
    }
    const onMove = (e: MouseEvent) => {
      keyAt.current = null
      pointer.current = { x: e.clientX, y: e.clientY }
      return lookAt()
    }
    const onLeave = () => {
      pointer.current = null
      lookAt()
    }
    /** The mouse itself: not what the browser reports as it because the rows moved, or because a menu came over them. */
    const onMouse = (e: MouseEvent) => {
      if (keyAt.current && !e.movementX && !e.movementY) return
      keyAt.current = null
      if (e.type === 'mouseleave') onLeave()
      else onMove(e)
    }
    /** Scrolls until the marked cell can be seen: also sideways, in a narrow grid. */
    const showKey = () => {
      const r = keyRow()
      if (r < firstRow()) scrollEl.scrollTop = r * ROW_H
      else if (r >= firstRow() + rowsShown()) scrollEl.scrollTop = (r - rowsShown() + 1) * ROW_H
      const at = keyAt.current!
      const { side } = at
      const [call, put] = [layout.calls.at(-1)!, layout.puts[0]]
      const room = strikeLeft() - scrollLeft
      if (side < 0 && room < call.w) scrollEl.scrollLeft = call.x
      if (side > 0 && panelW - room - layout.strikeW < put.w) scrollEl.scrollLeft = put.x + put.w - panelW
      onScroll()
      keyAt.current = at // that scroll was not the reader's
    }
    /** rows that are all in view */
    const rowsShown = () => Math.max(1, Math.floor((h - HEADER_H) / ROW_H))
    /** The keys start at the money, or in the middle when that is out of view. */
    const startKeys = () => {
      const [first, end] = [firstRow(), Math.min(n, firstRow() + rowsShown())]
      const money = levels?.spot ?? -1
      keyAt.current = { call: strikes[money >= first && money < end ? money : Math.floor((first + end) / 2)].call, side: -1 }
    }
    const onKey = (e: KeyboardEvent) => {
      const down = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0
      const right = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0
      if ((!down && !right) || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || !roomy) return
      e.preventDefault()
      const r = keyRow()
      if (r < 0) startKeys()
      else keyAt.current = { call: strikes[Math.max(0, Math.min(n - 1, r + down))].call, side: Math.max(-1, Math.min(1, keyAt.current!.side + right)) }
      showKey()
      lookAt()
    }
    const onFocus = () => {
      const r = keyRow()
      if (!roomy || (r < 0 && !scrollEl.matches(':focus-visible'))) return
      if (r < 0) startKeys()
      showKey()
      lookAt()
    }
    const onBlur = () => keyAt.current && onLeave()
    menuPlace(scrollEl, canvas, (pointer) => {
      const r = keyRow()
      if (!roomy || (r < 0 && pointer)) return
      if (r < 0) startKeys()
      showKey()
      return keyPoint()
    })
    const pick = (e: MouseEvent) => {
      // A scroll event, a new size or a frame may still be on its way. Don't pick through it.
      if (!still() || Math.abs(scrollEl.scrollTop - scrollTop) >= 1 || Math.abs(scrollEl.scrollLeft - scrolledTo) >= 1) return
      const { r, col, strike, spot } = onMove(e)
      if (spot) return { key: 'centre', act: () => centre(true) }
      if (r < 0) return
      const s = strikes[r]
      const { link, onPick, onStrike } = live.current
      if (isPrice(col)) {
        const append = e.shiftKey || e.metaKey
        const symbol = col.right === 'call' ? s.call : s.put
        return {
          key: JSON.stringify([link, expKey, symbol, col.right, col.id, append]),
          act: () => onPick(s, col.right, col.id === 'bid' ? 'sell' : 'buy', append)
        }
      }
      if (strike && onStrike) return { key: JSON.stringify([link, expKey, s.strike]), act: () => onStrike(s.strike) }
    }

    // What is pressed in a menu is what the menu names, so it can open on a grid that still moves.
    const onContextMenu = (e: MouseEvent) => {
      if (atMenuPlace()) return live.current.onMenu?.(e, { strike: strikes[keyRow()], right: (['call', undefined, 'put'] as const)[keyAt.current!.side + 1] })
      const { r, strike, head } = onMove(e)
      const y = e.clientY - canvas.getBoundingClientRect().top
      if (!roomy || (r < 0 && y >= HEADER_H)) return
      const x = e.clientX - canvas.getBoundingClientRect().left + scrollLeft
      live.current.onMenu?.(e, r < 0 ? { column: head ?? undefined } : { strike: strikes[r], right: strike ? undefined : x < strikeLeft() + layout.strikeW / 2 ? 'call' : 'put' })
    }

    // ---- wiring ----
    const unsubs: (() => void)[] = []
    for (let r = 0; r < n; r++) {
      const s = strikes[r]
      const listen = (sym: string, slot: number, bit: number) => {
        const on = (q: Quote | undefined, now: number) => {
          flash(slot, q?.bid, now)
          flash(slot + 1, q?.ask, now)
          widenQuotes(Math.max(q?.bid ?? 0, q?.ask ?? 0))
          if (q?.openInterest !== undefined && q.openInterest > maxOi) {
            maxOi = q.openInterest
            fullDirty = true
            schedule()
          }
        }
        on(getQuote(sym), 0)
        unsubs.push(
          subscribeQuote(sym, (q) => {
            on(q, performance.now())
            const y = rowY(r)
            if (y > HEADER_H - ROW_H && y < h) touch(r, bit)
          })
        )
      }
      listen(s.callStreamer, r * 4, 1)
      listen(s.putStreamer, r * 4 + 2, 2)
    }
    unsubs.push(onQuoteFlush(() => flashTimer !== null && sweepFlashes()))
    if (spotSym) {
      retain([spotSym])
      unsubs.push(subscribeQuote(spotSym, readLevels), () => release([spotSym]))
    }

    ;(canvas as unknown as Record<string, unknown>).__grid = {
      rowCount: () => n,
      columns: () => [...layout.calls, ...layout.puts].map(handleId),
      cellPoint: (row: number, id: string) => {
        if (row < 0 || row >= n) return null
        const col = id === 'strike' ? { x: strikeLeft(), w: layout.strikeW } : [...layout.calls, ...layout.puts].find((c) => handleId(c) === id)
        return col ? { x: col.x + col.w / 2 - scrollLeft, y: rowY(row) + ROW_H / 2 } : null
      },
      getRow: (row: number) => {
        const s = strikes[row]
        if (!s) return null
        const out: Record<string, unknown> = { strike: s.strike, call: s.call, put: s.put }
        for (const c of [...layout.calls, ...layout.puts]) out[handleId(c)] = cellText(c, getQuote(c.right === 'call' ? s.callStreamer : s.putStreamer) ?? NO_QUOTE, s.strike)
        return out
      },
      /** false while the grid only says that there is not enough room */
      roomy: () => roomy,
      /** the rows are where the screen shows them: a press now picks */
      still,
      /** the text last painted in a cell */
      drawn: (row: number, id: string) => drawnText[row * slots + [...layout.calls, ...layout.puts].findIndex((c) => handleId(c) === id)],
      visibleRows: () => [firstRow(), lastRow()],
      levels: () => ({ price: spot, ...levels }),
      describe
    }

    redraw.current = () => {
      readLevels()
      fullDirty = true
      schedule()
    }

    scrollEl.addEventListener('scroll', onScroll, { passive: true })
    canvas.addEventListener('mouseenter', onMouse)
    canvas.addEventListener('mousemove', onMouse)
    canvas.addEventListener('mouseleave', onMouse)
    scrollEl.addEventListener('keydown', onKey)
    scrollEl.addEventListener('focus', onFocus)
    scrollEl.addEventListener('blur', onBlur)
    canvas.addEventListener('contextmenu', onContextMenu)
    const unbind = bindCanvasPress(canvas, pick, onLeave)
    const ro = new ResizeObserver(resize)
    ro.observe(scrollEl)
    const offDensity = onDensity(resize)
    readLevels()
    relayout()
    keepPlace()
    paint()
    moving = true
    schedule()

    return () => {
      destroyed = true
      if (raf) cancelAnimationFrame(raf)
      if (flashTimer !== null) clearTimeout(flashTimer)
      redraw.current = () => {}
      for (const u of unsubs) u()
      scrollEl.removeEventListener('scroll', onScroll)
      canvas.removeEventListener('mouseenter', onMouse)
      canvas.removeEventListener('mousemove', onMouse)
      canvas.removeEventListener('mouseleave', onMouse)
      scrollEl.removeEventListener('keydown', onKey)
      scrollEl.removeEventListener('focus', onFocus)
      scrollEl.removeEventListener('blur', onBlur)
      canvas.removeEventListener('contextmenu', onContextMenu)
      unbind()
      ro.disconnect()
      offDensity()
    }
  }, [strikes, expKey, spotSym, columns, decimals, look])

  const inDoubt = (symbol: string) => props.marks.get(symbol)?.orders.some((o) => o.unconfirmed)
  const unconfirmed = strikes.some((s) => inDoubt(s.call) || inDoubt(s.put))
  return (
    <div className="scroll grid-scroll" ref={scrollRef} tabIndex={0} aria-label="Strikes: arrows go from one to the next, and between calls and puts">
      <div className="grid-sticky">
        <canvas className="grid-canvas" ref={canvasRef} aria-label={unconfirmed ? 'Option Chain, working orders unconfirmed' : 'Option Chain'} />
      </div>
      <div className="grid-spacer" ref={spacerRef} />
    </div>
  )
})

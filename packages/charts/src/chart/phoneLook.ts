/**
 * How the chart reads on a phone (`look: 'phone'`): a legend that wraps and folds, rounded tags with the words of a
 * position, an order or an alert at the left and its price at the right, and a tag at the edge for each line that is
 * out of view. Pure painting: ChartEngine says what is there, and keeps the boxes these return for the finger.
 */
import { placeTags } from '../core/priceTags.ts'
import { crispLine, type Painter, SOLID } from '../render/painter.ts'

export const PHONE = {
  /** Points a fitted price range keeps free of the legend's top edge, and of the time axis. */
  headroom: 44,
  footroom: 22,
  /** The most of the plot's height the volume takes, and how strong it is. */
  volume: 0.13,
  volumeAlpha: 0.24,
  /** A study pane's part of the plot, and how many show at once. */
  study: 0.16,
  studies: 2,
  /** In a plot lower than this there are none. */
  studyRoom: 300,
  /** Points between two price labels, at least. */
  labels: 56,
  /** A finger's reach round a drawing's handle, and round its lines. */
  grip: 22,
  line: 12,
  /** How near a bar's high or low takes a point being drawn. */
  snap: 8
} as const

const FONT = 11.5
const TAG = 19
const RADIUS = 5
const PAD = 6
const GAP = 4
const LEGEND_ROW = 16
const LEGEND_ROWS = 2
/** How far down from the top of the plot it can reach. */
export const LEGEND_FOOT = LEGEND_ROWS * LEGEND_ROW
/** Tags at one edge for lines out of view; more of them are counted. */
const EDGE_TAGS = 3

/** Where the plot is: `top` to `bottom` holds the bars, prices stand right of `plotW` in `axisW`. */
export interface PhonePlace {
  left: number
  plotW: number
  axisW: number
  width: number
  top: number
  /** Nothing of a line stands above it: the legend is there, and buttons. */
  tagsFrom: number
  bottom: number
  /** What floats over the plot for a while: tags at the edge stand clear of it. */
  over?: PlotBox
  ground: string
}

export interface PlotBox {
  x0: number
  x1: number
  y0: number
  y1: number
}

export interface PhoneLine {
  id: string
  kind: 'position' | 'order' | 'alert'
  y: number
  /** The left tag, and in the muted or warning colour what follows it. */
  text: string
  note?: string
  noteColor?: string
  /** The right tag. */
  price: string
  /** Out of view: the same line at the edge. */
  edge?: string
  color: string
  /** Filled, with the words in `ink`: the line in hand. */
  fill: string
  ink: string
  dash: readonly number[]
  active: boolean
  handle: boolean
}

export interface PhoneBox {
  kind: PhoneLine['kind'] | 'handle' | 'edge' | 'indicator' | 'more' | 'page'
  /** Every line it stands for, topmost first; the indicator for a name in the legend. */
  ids: string[]
  x0: number
  x1: number
  y0: number
  y1: number
}

const at = (b: PhoneBox, x: number, y: number, slack: number) => x >= b.x0 - slack && x <= b.x1 + slack && y >= b.y0 - slack && y <= b.y1 + slack
/** The box under a finger: one it is on, else the nearest within `slack`. */
export function boxAt(boxes: readonly PhoneBox[], x: number, y: number, slack = 8): PhoneBox | undefined {
  const on = boxes.findLast((b) => at(b, x, y, 0))
  if (on) return on
  let best: PhoneBox | undefined
  let far = Infinity
  for (const b of boxes) {
    if (!at(b, x, y, slack)) continue
    const d = Math.hypot(Math.max(b.x0 - x, 0, x - b.x1), Math.max(b.y0 - y, 0, y - b.y1))
    if (d < far) [best, far] = [b, d]
  }
  return best
}

export function roundRect(p: Painter, x: number, y: number, w: number, h: number, r: number): void {
  const q = Math.PI / 2
  p.beginPath()
  p.moveTo(x + r, y)
  p.lineTo(x + w - r, y)
  p.arc(x + w - r, y + r, r, -q, 0)
  p.lineTo(x + w, y + h - r)
  p.arc(x + w - r, y + h - r, r, 0, q)
  p.lineTo(x + r, y + h)
  p.arc(x + r, y + h - r, r, q, 2 * q)
  p.lineTo(x, y + r)
  p.arc(x + r, y + r, r, 2 * q, 3 * q)
  p.closePath()
}

interface TagLook {
  color: string
  fill?: string
  ink?: string
}

/** One tag, its top left at (x, y); returns its width. `text` and `note` stand on one line. */
function tag(p: Painter, x: number, y: number, h: number, font: number, text: string, look: TagLook, ground: string, note?: string, noteColor?: string): number {
  p.setFont(font, 600)
  const tw = p.measureText(text)
  const w = Math.ceil(tw + (note ? p.measureText(note) + 5 : 0) + 2 * PAD)
  const px = 1 / p.pixelRatio
  const x0 = Math.round(x * p.pixelRatio) * px
  const y0 = Math.round(y * p.pixelRatio) * px
  roundRect(p, x0 + 0.5, y0 + 0.5, w - 1, h - 1, RADIUS - 0.5)
  p.setFillColor(look.fill ?? ground)
  p.fill()
  p.setStrokeColor(look.fill ?? look.color)
  p.setLineWidth(1)
  p.setLineDash(SOLID)
  p.stroke()
  p.setFillColor(look.fill ? (look.ink ?? ground) : look.color)
  p.fillText(text, x0 + PAD, y0 + h / 2, 'left', 'middle')
  if (note) {
    p.setFillColor(look.fill ? (look.ink ?? ground) : (noteColor ?? look.color))
    p.fillText(note, x0 + PAD + tw + 5, y0 + h / 2, 'left', 'middle')
  }
  return w
}

const tagWidth = (p: Painter, font: number, l: PhoneLine) => {
  p.setFont(font, 600)
  return Math.ceil(p.measureText(l.text) + (l.note ? p.measureText(l.note) + 5 : 0) + 2 * PAD)
}

function rule(p: Painter, y: number, x0: number, x1: number, color: string, dash: readonly number[]): void {
  const cy = crispLine(y, 1, p.pixelRatio)
  p.setStrokeColor(color)
  p.setLineWidth(1)
  p.setLineDash(dash)
  p.beginPath()
  p.moveTo(x0, cy)
  p.lineTo(x1, cy)
  p.stroke()
  p.setLineDash(SOLID)
}

const inView = (g: PhonePlace, y: number) => y >= g.top && y <= g.bottom

/**
 * The lines in view, their words at the left and a handle on the one in hand. Lines too close for tags above one
 * another have them side by side; where those would take most of the width, one tag counts the orders.
 */
export function paintLines(p: Painter, g: PhonePlace, lines: readonly PhoneLine[], scale: number): PhoneBox[] {
  const h = Math.round(TAG * scale)
  const font = FONT * scale
  const boxes: PhoneBox[] = []
  const shown = lines.filter((l) => inView(g, l.y)).sort((a, b) => a.y - b.y)
  for (const l of shown) rule(p, l.y, g.left, g.width, l.color, l.dash)
  const box = (kind: PhoneBox['kind'], ids: string[], x: number, y: number, w: number) => boxes.push({ kind, ids, x0: x, x1: x + w, y0: y - h / 2, y1: y + h / 2 })
  for (let from = 0, to = 1; from < shown.length; from = to++) {
    while (to < shown.length && shown[to]!.y - shown[to - 1]!.y < h + 1) to++
    // what is held first, then from the highest price down
    const group = shown.slice(from, to).sort((a, b) => Number(b.kind === 'position') - Number(a.kind === 'position'))
    const widths = group.map((l) => tagWidth(p, font, l))
    const all = widths.reduce((a, w) => a + w + GAP, 0)
    const folded = group.length > 1 && all > (g.plotW - g.left) * 0.86
    const apart = folded ? group.filter((l) => l.kind === 'position' || l.active) : group
    let x = g.left + 8
    for (const l of apart) {
      const w = tag(p, x, l.y - h / 2, h, font, l.text, { color: l.color, ...(l.active ? { fill: l.fill, ink: l.ink } : null) }, g.ground, l.note, l.noteColor)
      box(l.kind, [l.id], x, l.y, w)
      x += w + GAP
    }
    const rest = group.filter((l) => !apart.includes(l))
    if (rest.length) {
      const y = rest.reduce((a, l) => a + l.y, 0) / rest.length
      const color = rest.every((l) => l.color === rest[0]!.color) ? rest[0]!.color : g.ground
      const word = rest.every((l) => l.kind === 'alert') ? 'alerts' : rest.some((l) => l.kind === 'alert') ? 'lines' : 'orders'
      const w = tag(p, x, y - h / 2, h, font, rest.length === 1 ? rest[0]!.text : `${rest.length} ${word}`, color === g.ground ? { color: '#8a8a8a' } : { color }, g.ground)
      // a tag that counts alerts and orders asks about the orders: an alert has its own line to tap
      const orders = rest.filter((l) => l.kind === 'order')
      box(orders.length ? 'order' : 'alert', (orders.length ? orders : rest).map((l) => l.id).reverse(), x, y, w)
    }
  }
  for (const l of shown) {
    if (!l.handle) continue
    const w = 34
    let x = (g.left + g.plotW) / 2 - w / 2
    // beside the words that stand there, its own or a neighbour's
    for (const b of boxes) if (b.kind !== 'handle' && b.y0 < l.y + h / 2 && b.y1 > l.y - h / 2 && b.x0 < x + w + GAP && b.x1 > x - GAP) x = Math.min(b.x1 + GAP, g.plotW - w - 2)
    roundRect(p, x, l.y - h / 2, w, h, h / 2)
    p.setFillColor(l.fill)
    p.fill()
    p.setStrokeColor(l.ink)
    p.setLineWidth(1.5)
    p.beginPath()
    for (const dy of [-2.5, 2.5]) {
      p.moveTo(x + 11, l.y + dy)
      p.lineTo(x + w - 11, l.y + dy)
    }
    p.stroke()
    box('handle', [l.id], x, l.y, w)
  }
  return boxes
}

export interface PhoneLast {
  y: number
  text: string
  fill: string
  ink: string
  note?: string
  noteColor: string
}

/** The prices at the right: the last one filled, with its countdown under it, the lines' own, and the tags of lines out of view. */
export function paintPrices(p: Painter, g: PhonePlace, lines: readonly PhoneLine[], last: PhoneLast | undefined, labelYs: readonly number[], scale: number): PhoneBox[] {
  const h = Math.round(TAG * scale)
  const font = FONT * scale
  const right = g.plotW + g.axisW - 2
  const boxes: PhoneBox[] = []

  // out of view: the nearest at the edge, further ones towards the middle
  const edges: { ids: string[]; text: string; color: string; x: number; y: number; w: number }[] = []
  p.setFont(font, 600)
  const edge = (list: PhoneLine[], up: boolean) => {
    if (!list.length) return
    const own = list.length > EDGE_TAGS ? list.slice(0, EDGE_TAGS - 1) : list
    const more = list.slice(own.length)
    const rows = [...own.map((l) => ({ ids: [l.id], text: l.edge!, color: l.color })), ...(more.length ? [{ ids: more.map((l) => l.id), text: `${more.length} more`, color: more[0]!.color }] : [])]
    const said = rows.map((r) => `${r.text} ${up ? '↑' : '↓'}`)
    const widths = said.map((text) => Math.ceil(p.measureText(text)) + 2 * PAD)
    const tall = rows.length * (h + 3)
    let y = up ? g.tagsFrom : g.bottom - 3 - h
    // clear of what floats there, on its side towards the middle, where that leaves room; beside a price a tag starts further left
    const { over } = g
    if (over && over.x1 > g.plotW - GAP - Math.max(...widths) && over.x0 < right) {
      if (up && over.y0 < y + tall && over.y1 > y && over.y1 + 3 + tall <= g.bottom) y = over.y1 + 3
      else if (!up && over.y1 > y + h - tall && over.y0 < y + h && over.y0 - tall >= g.tagsFrom) y = over.y0 - 3 - h
    }
    for (const [i, r] of rows.entries()) {
      const text = said[i]!
      const w = widths[i]!
      edges.push({ ...r, text, x: right - w, y, w })
      y += up ? h + 3 : -h - 3
    }
  }
  edge(lines.filter((l) => l.edge && l.y < g.top).sort((a, b) => b.y - a.y), true)
  edge(lines.filter((l) => l.edge && l.y > g.bottom).sort((a, b) => a.y - b.y), false)

  const tags: { y: number; h: number; text: string; line?: PhoneLine }[] = []
  // placeTags centres the first 18 points of a tag on its price
  const centred = (y: number) => y - h / 2 + 9
  // without an axis there is no place for them
  if (g.axisW) for (const l of lines) if (inView(g, l.y) && !tags.some((t) => t.text === l.price && t.line!.color === l.color)) tags.push({ y: centred(l.y), h: h + 1, text: l.price, line: l })
  let pin = -1
  if (last && inView(g, last.y)) {
    const note = last.note && g.bottom - g.top >= 120 ? 13 : 0
    pin = tags.push({ y: centred(last.y), h: h + 1 + note, text: last.text }) - 1
  }
  const tops = placeTags(tags, pin, g.top, g.bottom)
  // a price stands on its line: the tag of a line out of view makes way, to the left of it
  const priceAt = (i: number) => {
    p.setFont(font, 600)
    return right - Math.ceil(p.measureText(tags[i]!.text)) - 2 * PAD
  }
  for (const e of edges) {
    const beside = tags.flatMap((t, i) => (tops[i] != null && tops[i]! < e.y + h + 1 && tops[i]! + t.h > e.y - 1 ? [priceAt(i)] : []))
    if (beside.length) e.x = Math.max(g.left + 2, Math.min(...beside) - GAP - e.w)
  }
  // a tag can straddle two labels: hide both in full
  const covered = [...edges.flatMap((e) => (e.x + e.w > g.plotW ? [[e.y, e.y + h]] : [])), ...tags.flatMap((t, i) => (tops[i] == null ? [] : [[tops[i]!, tops[i]! + t.h]]))]
  p.setFillColor(g.ground)
  for (const y of labelYs) if (covered.some(([a, b]) => y + 6 >= a! && y - 6 <= b!)) p.fillRect(g.plotW, y - 8, g.axisW, 16)
  for (const e of edges) {
    tag(p, e.x, e.y, h, font, e.text, { color: e.color }, g.ground)
    boxes.push({ kind: 'edge', ids: e.ids, x0: e.x, x1: e.x + e.w, y0: e.y, y1: e.y + h })
  }
  for (let i = 0; i < tags.length; i++) {
    const y = tops[i]
    if (y == null) continue
    const { text, line, h: tall } = tags[i]!
    const x = priceAt(i)
    const look = line ? { color: line.color, ...(line.active ? { fill: line.fill, ink: line.ink } : null) } : { color: last!.fill, fill: last!.fill, ink: last!.ink }
    tag(p, x, y, h, font, text, look, g.ground)
    if (line) boxes.push({ kind: line.kind, ids: [line.id], x0: x, x1: right, y0: y, y1: y + h })
    else if (tall > h + 1) {
      p.setFont(FONT - 1, 500)
      p.setFillColor(last!.noteColor)
      p.fillText(last!.note!, right - PAD, y + h + 7, 'right', 'middle')
    }
  }
  return boxes
}

export interface PhoneMeasure {
  /** The two bars and their closes, the earlier one first. */
  a: { x: number; y: number }
  b: { x: number; y: number }
  parts: readonly { text: string; color: string }[]
  band: string
  color: string
  panel: string
}

/** Two bars held by two fingers: what lies between them, and the words above it clear of the legend. */
export function paintMeasure(p: Painter, g: PhonePlace, m: PhoneMeasure, scale: number): void {
  p.setFillColor(m.band)
  p.fillRect(m.a.x, g.top, m.b.x - m.a.x, g.bottom - g.top)
  p.setStrokeColor(m.color)
  p.setLineWidth(1)
  p.setLineDash(SOLID)
  p.beginPath()
  for (const { x } of [m.a, m.b]) {
    const cx = crispLine(x, 1, p.pixelRatio)
    p.moveTo(cx, g.top)
    p.lineTo(cx, g.bottom)
  }
  p.stroke()
  for (const { x, y } of [m.a, m.b]) {
    p.beginPath()
    p.arc(x, y, 5, 0, Math.PI * 2)
    p.setFillColor(g.ground)
    p.fill()
    p.beginPath()
    p.arc(x, y, 3.5, 0, Math.PI * 2)
    p.setFillColor(m.color)
    p.fill()
  }
  p.setFont(13 * scale, 600)
  const widths = m.parts.map((s) => p.measureText(s.text))
  const h = 28 * scale
  const w = widths.reduce((sum, v) => sum + v + 9, 15)
  const x = Math.max(g.left + 8, Math.min(g.plotW - w - 4, (m.a.x + m.b.x - w) / 2))
  const y = g.tagsFrom
  roundRect(p, x, y, w, h, h / 2)
  p.setFillColor(m.panel)
  p.fill()
  let at = x + 12
  m.parts.forEach(({ text, color }, i) => {
    p.setFillColor(color)
    p.fillText(text, at, y + h / 2, 'left', 'middle')
    at += widths[i]! + 9
  })
}

/** A small clock: the drawing beside it is not on the server yet. */
export function paintClock(p: Painter, x: number, y: number, color: string, ground: string): void {
  p.beginPath()
  p.arc(x, y, 6, 0, Math.PI * 2)
  p.setFillColor(ground)
  p.fill()
  p.setStrokeColor(color)
  p.setLineWidth(1.2)
  p.setLineDash(SOLID)
  p.beginPath()
  p.arc(x, y, 5, 0, Math.PI * 2)
  p.moveTo(x, y - 3)
  p.lineTo(x, y)
  p.lineTo(x + 2.4, y + 1.2)
  p.stroke()
}

export interface LegendItem {
  /** Set for a name that can be tapped. */
  id?: string
  name: string
  value?: string
  nameColor: string
  color: string
  /** Outlined, as the tag that says the account is simulated. */
  boxed?: boolean
  strong?: boolean
  /** Starts a new row. */
  line?: boolean
}

/** The legend from (g.left, g.top), wrapped at `right`. What doesn't fit in its rows is counted at the end of the last. `over`: a ground for words that stand over lines. */
export function paintLegend(p: Painter, g: PhonePlace, items: readonly LegendItem[], right: number, rows = LEGEND_ROWS, over?: string): PhoneBox[] {
  const boxes: PhoneBox[] = []
  const left = g.left + 10
  const font = (i: LegendItem) => p.setFont(i.strong ? FONT + 1.5 : FONT, i.strong || i.boxed ? 600 : 500)
  const widthOf = (i: LegendItem) => {
    font(i)
    return p.measureText(i.name) + (i.value ? p.measureText(i.value) + 4 : 0) + (i.boxed ? 10 : 0)
  }
  const placed: { item: LegendItem; x: number; row: number; w: number }[] = []
  let x = left, row = 0
  for (const item of items) {
    const w = widthOf(item)
    if (x > left && (item.line || x + w > right)) {
      x = left
      row++
    }
    placed.push({ item, x, row, w })
    x += w + 9
  }
  let shown = placed.filter((i) => i.row < rows)
  p.setFont(FONT, 500)
  const chip = p.measureText('+00')
  if (shown.length < placed.length) {
    while (shown.length > 1 && shown.at(-1)!.row === rows - 1 && shown.at(-1)!.x + shown.at(-1)!.w + 9 + chip > right) shown = shown.slice(0, -1)
  }
  const y = (r: number) => g.top + 7 + r * LEGEND_ROW
  for (const { item, x: x0, row: r, w } of shown) {
    const cy = y(r)
    if (over) {
      p.setAlpha(0.85)
      p.setFillColor(over)
      p.fillRect(x0 - 4, cy - 7, w + 9, 14)
      p.setAlpha(1)
    }
    if (item.boxed) {
      roundRect(p, x0 + 0.5, cy - 7, w - 1, 14, 4)
      p.setStrokeColor(item.color)
      p.setLineWidth(1)
      p.stroke()
    }
    font(item)
    p.setFillColor(item.boxed ? item.color : item.nameColor)
    p.fillText(item.name, x0 + (item.boxed ? 5 : 0), cy, 'left', 'middle')
    if (item.value) {
      const nw = p.measureText(item.name)
      p.setFillColor(item.color)
      p.fillText(item.value, x0 + nw + 4, cy, 'left', 'middle')
    }
    if (item.id) boxes.push({ kind: 'indicator', ids: [item.id], x0, x1: x0 + w, y0: cy - LEGEND_ROW / 2, y1: cy + LEGEND_ROW / 2 })
  }
  const hidden = placed.slice(shown.length)
  if (hidden.length) {
    const last = shown.at(-1)
    const onLast = last && last.row === rows - 1
    const x0 = onLast ? last.x + last.w + 9 : left
    const cy = y(rows - 1)
    p.setFont(FONT, 600)
    p.setFillColor(items[0]!.nameColor)
    const text = `+${hidden.length}`
    p.fillText(text, x0, cy, 'left', 'middle')
    boxes.push({ kind: 'more', ids: hidden.flatMap((i) => i.item.id ?? []), x0, x1: x0 + p.measureText(text), y0: cy - LEGEND_ROW / 2, y1: cy + LEGEND_ROW / 2 })
  }
  return boxes
}

/** How far along a movement of `ms` is, without a bounce: a critically damped spring. */
export const settle = (elapsed: number, ms: number) => {
  if (elapsed >= ms) return 1
  const k = 9.2 * Math.max(0, elapsed / ms)
  return 1 - (1 + k) * Math.exp(-k)
}

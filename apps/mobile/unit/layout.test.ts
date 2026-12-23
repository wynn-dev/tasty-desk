import { describe, expect, it } from 'vitest'
import { BAR, headerLines, pageIn, tabText, PANE_MIN, SASH, DESK_SPLIT, besideCorners, chooseLayout, cornerHeight, deskBar, deskWidths, dragSash, headerRows, noticeRoom, sheetFills, sheetRoom, sheetSpace, sheetWidth, spaceIn, type DeskSplit, type LayoutInput } from '../lib/layout'
import { DUO_POSES } from '../lib/testing'

const { closed, closedLeft, closedRight, flat, upright, book, tabletop, iphone, iphoneSide } = DUO_POSES
const ipad: LayoutInput = { ...flat, width: 820, height: 1180, hinge: null, occlusions: [], segments: [{ x: 0, y: 0, width: 820, height: 1180 }], insets: { top: 24, right: 0, bottom: 20, left: 0 } }

describe('which layout', () => {
  it('uses tabs on the outer screen and on an iPhone, either way up', () => {
    for (const p of [closed, closedLeft, closedRight, iphone, iphoneSide]) expect(chooseLayout(p)).toEqual({ mode: 'compact' })
  })

  it('opens flat into three panes, two when upright, and splits across a half-open fold', () => {
    expect(chooseLayout(flat)).toEqual({ mode: 'desk', columns: 3 })
    expect(chooseLayout(upright)).toEqual({ mode: 'desk', columns: 2 })
    expect(chooseLayout(book)).toEqual({ mode: 'split', axis: 'row', first: book.segments[0], second: book.segments[1] })
    expect(chooseLayout(tabletop)).toMatchObject({ mode: 'split', axis: 'column' })
  })

  it('gives an iPad two or three panes', () => {
    expect(chooseLayout(ipad)).toEqual({ mode: 'desk', columns: 2 })
    expect(chooseLayout({ ...ipad, width: 1180 })).toEqual({ mode: 'desk', columns: 3 })
  })
})

describe('free space', () => {
  it('takes a status bar as wide as the window as a top edge, not as a corner', () => {
    expect(spaceIn(iphone)).toEqual({ top: 62, right: 0, bottom: 34, left: 0, tl: null, tr: null, bl: null, br: null })
  })

  it('goes round the housing, and leaves the rest of that edge free', () => {
    expect(spaceIn(closed)).toEqual({ top: 0, right: 0, bottom: 34, left: 0, tl: null, tr: { width: 90, height: 174 }, bl: null, br: null })
    expect(spaceIn(flat)).toMatchObject({ top: 0, right: 0, tr: { width: 90, height: 124 } })
    expect(spaceIn(upright)).toMatchObject({ top: 0, right: 0, tr: { width: 150, height: 82 } })
    expect(spaceIn(closedLeft)).toMatchObject({ top: 0, left: 0, tl: { width: 90, height: 82 }, tr: null })
    expect(spaceIn(closedRight)).toMatchObject({ right: 0, tr: null, br: { width: 90, height: 82 } })
  })

  it('keeps an iPhone on its side clear of the island on both sides', () => {
    expect(spaceIn(iphoneSide)).toMatchObject({ top: 0, left: 62, right: 62, tl: null, tr: null })
  })

  it('is per pane: only the one the housing reaches into goes round it', () => {
    const [a, b] = book.segments
    expect(spaceIn(book, a)).toMatchObject({ top: 0, bottom: 34, tr: null })
    expect(spaceIn(book, b)).toMatchObject({ tr: { width: 90, height: 124 } })
    const [up, down] = tabletop.segments
    expect(spaceIn(tabletop, up)).toMatchObject({ bottom: 0, tr: { width: 150, height: 82 } })
    expect(spaceIn(tabletop, down)).toEqual({ top: 0, right: 0, bottom: 34, left: 0, tl: null, tr: null, bl: null, br: null })
    // the side pane under the desk's bar
    expect(spaceIn(flat, { x: 620, y: BAR, width: 331, height: 627 })).toMatchObject({ tr: { width: 90, height: 82 } })
    expect(spaceIn(flat, { x: 0, y: BAR, width: 240, height: 627 }).tr).toBeNull()
  })

  it('no pane anywhere draws over what covers the window', () => {
    for (const [name, p] of Object.entries(DUO_POSES)) {
      const l = chooseLayout(p)
      const panes = l.mode === 'split' ? [l.first, l.second] : [{ x: 0, y: 0, width: p.width, height: p.height }]
      for (const pane of panes) {
        const s = spaceIn(p, pane)
        // the first row, beside the corners, and everything under the pane's top
        const first = { x: pane.x + s.left + (s.tl?.width ?? 0), y: pane.y + s.top, width: besideCorners(pane.width, s), height: Math.max(1, cornerHeight(s)) }
        const rest = { x: pane.x + s.left, y: first.y + first.height, width: pane.width - s.left - s.right, height: pane.height - s.top - first.height - s.bottom }
        const bars = p.occlusions.filter((o) => o.y < p.height / 2)
        for (const o of bars)
          for (const r of [first, rest]) {
            const over = r.x < o.x + o.width && o.x < r.x + r.width && r.y < o.y + o.height && o.y < r.y + r.height
            expect(over, `${name}: ${JSON.stringify({ r, o })}`).toBe(false)
          }
        expect(first.width, name).toBeGreaterThanOrEqual(360)
      }
    }
  })
})

describe('a page without the desk', () => {
  it.each(Object.entries(DUO_POSES) as [string, LayoutInput][])('%s: scrolls clear of the housing, the clock and the fold', (_, w) => {
    const { room, pad } = pageIn(w)
    const at = { x: pad.paddingLeft, y: pad.paddingTop, right: room.maxWidth - pad.paddingRight, bottom: room.maxHeight - pad.paddingBottom }
    expect(at.right - at.x).toBeGreaterThan(280)
    expect(at.bottom - at.y).toBeGreaterThan(200)
    for (const o of w.occlusions) expect(at.right <= o.x || at.x >= o.x + o.width || at.y >= o.y + o.height || at.bottom <= o.y).toBe(true)
    expect(at.y).toBeGreaterThanOrEqual(chooseLayout(w).mode === 'split' ? 0 : Math.min(w.insets.top, 62))
    if (w.segments.length > 1) expect(room).toEqual({ maxWidth: Math.floor(w.segments[0].width), maxHeight: Math.floor(w.segments[0].height) })
  })
})

describe('desk', () => {
  it('gives the bar two rows where the housing is two rows deep', () => {
    expect(deskBar(spaceIn(flat))).toEqual({ height: BAR, rows: 1 })
    expect(deskBar(spaceIn(upright))).toEqual({ height: 82, rows: 2 })
    expect(deskBar(spaceIn(tabletop, tabletop.segments[0]))).toEqual({ height: 82, rows: 2 })
    expect(deskBar(spaceIn(ipad))).toEqual({ height: BAR, rows: 1 })
  })

  const sizes: [number, 2 | 3][] = [
    [600, 2],
    [669, 2],
    [820, 2],
    [880, 3],
    [951, 3],
    [1180, 3],
    [1366, 3]
  ]
  const splits: DeskSplit[] = [DESK_SPLIT, { three: [0, 0], two: 0 }, { three: [1, 1], two: 1 }, { three: [0.8, 0.2], two: 0.3 }, { three: [0.25, 0.95], two: 0.9 }]

  it('fills the width exactly and keeps every pane usable, whatever split was stored', () => {
    for (const [width, columns] of sizes)
      for (const split of splits) {
        const w = deskWidths(width, columns, split)
        expect(w.watch + w.chart + w.side + SASH * (columns - 1)).toBe(width)
        if (columns === 3) expect(w.watch).toBeGreaterThanOrEqual(PANE_MIN.watch)
        expect(w.chart).toBeGreaterThanOrEqual(PANE_MIN.chart)
        expect(w.side).toBeGreaterThanOrEqual(PANE_MIN.side)
      }
  })

  it('drags one sash and leaves the other where it stands', () => {
    const before = deskWidths(951, 3, DESK_SPLIT)
    const a = deskWidths(951, 3, dragSash(951, 3, DESK_SPLIT, 'watch', 30))
    expect(a).toEqual({ watch: before.watch + 30, chart: before.chart - 30, side: before.side })
    const b = deskWidths(951, 3, dragSash(951, 3, DESK_SPLIT, 'side', 2000))
    expect(b).toEqual({ watch: before.watch, chart: 951 - 2 * SASH - before.watch - PANE_MIN.side, side: PANE_MIN.side })
  })

  it('two panes resized to the end do not squeeze the three', () => {
    const three = deskWidths(951, 3, DESK_SPLIT)
    const moved = dragSash(669, 2, dragSash(669, 2, DESK_SPLIT, 'side', -900), 'side', 40)
    expect(deskWidths(669, 2, moved).chart).toBe(PANE_MIN.chart + 40)
    expect(deskWidths(951, 3, moved)).toEqual(three)
  })
})

describe('text', () => {
  const scales = [0.9, 1, 1.15, 1.3]
  const FOUR = ['TICKET', 'CHAIN', 'POS', 'ORD']
  const FIVE = ['WATCH', ...FOUR]
  const wide = (labels: readonly string[], text: number) => labels.join('').length * 8 * text + labels.length * 11

  it('shows every side tab whole, however narrow the pane was dragged and however large the text', () => {
    for (const text of scales) {
      for (const split of [DESK_SPLIT, { three: [0.25, 0.95], two: 0.95 } as DeskSplit]) {
        const w = deskWidths(flat.width, 3, split)
        const bar = deskBar(spaceIn(flat)).height
        const room = besideCorners(w.side, { ...spaceIn(flat, { x: flat.width - w.side, y: bar, width: w.side, height: flat.height - bar }), right: 0 })
        expect(wide(FOUR, tabText(room, FOUR, text))).toBeLessThanOrEqual(room)
        expect(tabText(room, FOUR, text)).toBeGreaterThanOrEqual(0.9)

        const two = deskWidths(upright.width, 2, split).side
        expect(wide(FIVE, tabText(two, FIVE, text))).toBeLessThanOrEqual(two)
        expect(tabText(two, FIVE, text)).toBeGreaterThanOrEqual(0.9)
      }
      for (const pane of [book.segments[1], tabletop.segments[1]]) {
        const p = pane === book.segments[1] ? book : tabletop
        const s = spaceIn(p, pane)
        const room = besideCorners(pane.width, { ...s, left: 0, right: 0 })
        expect(wide(FIVE, tabText(room, FIVE, text))).toBeLessThanOrEqual(room)
        expect(tabText(room, FIVE, text)).toBeGreaterThanOrEqual(Math.min(text, 1.1))
      }
    }
  })

  it('leaves a low window most of its height', () => {
    const lines = (p: LayoutInput, text: number) => headerLines(p.width, p.height, spaceIn(p), text)
    expect(lines(closed, 1)).toBe(3)
    expect(lines(iphone, 1)).toBe(3)
    expect(lines(iphoneSide, 1)).toBe(1)
    for (const text of scales) {
      for (const p of [closedLeft, closedRight, iphoneSide]) expect(lines(p, text)).toBeLessThanOrEqual(2)
      for (const p of [closed, closedLeft, closedRight, iphone, iphoneSide]) {
        const s = spaceIn(p)
        const header = Math.max(lines(p, text) * 40, cornerHeight(s)) + s.top
        const left = p.height - header - 51 - s.bottom
        expect(left / p.height, `${p.width}x${p.height}`).toBeGreaterThan(0.6)
      }
    }
  })
})

describe('the compact header', () => {
  it('its lines are as tall on every tab, so the account and Settings stay where they are', () => {
    for (const [name, p] of Object.entries({ closed, closedLeft, closedRight, iphone, iphoneSide }))
      for (const text of [1, 1.3]) {
        const s = spaceIn(p)
        const lines = headerLines(p.width, p.height, s, text)
        expect(headerRows(s, lines, true).row, name).toBe(headerRows(s, lines, false).row)
      }
  })

  it('the chart takes the line the symbol leaves, and goes round the rest of the housing', () => {
    const s = spaceIn(closed)
    const { row, corner } = headerRows(s, 3, true)
    expect(corner).toEqual({ width: s.tr!.width, height: s.tr!.height - 2 * row })
    expect(headerRows(s, 3, false).corner).toBeUndefined()
    expect(headerRows(spaceIn(iphone), 3, true)).toEqual({ row: 40 })
  })
})

describe('notices under the bars', () => {
  /** the pane they stand in and where they begin, as app/Shell.tsx has it */
  const under = (p: LayoutInput, chart: boolean) => {
    const l = chooseLayout(p)
    const pane = l.mode === 'split' ? l.first : { x: 0, y: 0, width: p.width, height: p.height }
    const s = spaceIn(p, pane)
    const lines = headerLines(p.width, p.height, s, 1)
    const { row, corner } = headerRows(s, lines, chart)
    const head = l.mode === 'compact' ? (corner ? 2 * row : Math.max(row * lines, cornerHeight(s))) : deskBar(s).height
    return { pane: { ...pane, x: pane.x + s.left, width: pane.width - s.left - s.right }, y: pane.y + s.top + head }
  }

  it('leave the button that closes one clear of the housing and the clock, in every pose and on the chart', () => {
    for (const [name, p] of Object.entries(DUO_POSES))
      for (const chart of [false, true]) {
        const { pane, y } = under(p, chart)
        const { left, right } = noticeRoom(p, pane, y)
        const at = { x: pane.x + left, right: pane.x + pane.width - right }
        for (const o of p.occlusions) if (y < o.y + o.height && y + 54 > o.y) expect(at.right <= o.x || at.x >= o.x + o.width, `${name} ${chart}`).toBe(true)
        expect(at.right - at.x, name).toBeGreaterThanOrEqual(320)
      }
  })

  it('however many there are, leave the screen under them and the tab bar in view', () => {
    const turned = { ...iphone, width: 874, height: 402, insets: { top: 0, right: 62, bottom: 20, left: 62 }, occlusions: [] }
    for (const [name, p] of Object.entries({ ...DUO_POSES, iphone, turned })) {
      const { pane, y } = under(p, false)
      const { most } = noticeRoom(p, pane, y)
      const tabs = chooseLayout(p).mode === 'compact' ? 51 + p.insets.bottom : 0
      expect(most, name).toBeGreaterThanOrEqual(56)
      // 28 for the line that counts them
      expect(pane.y + pane.height - y - 28 - most - tabs, name).toBeGreaterThanOrEqual(140)
    }
  })

  it('go in beside a housing that reaches past the bar, and take the whole width under one that does not', () => {
    const sides = (p: LayoutInput, chart = false) => {
      const { left, right } = noticeRoom(p, under(p, chart).pane, under(p, chart).y)
      return { left, right }
    }
    expect(sides(flat)).toEqual({ left: 0, right: 90 })
    expect(sides(closed)).toEqual({ left: 0, right: 0 })
    expect(sides(closed, true)).toEqual({ left: 0, right: 90 })
    expect(sides(iphone, true)).toEqual({ left: 0, right: 0 })
  })
})

describe('sheets', () => {
  it('a tall one ends under the housing or clock its sides reach, in every pose', () => {
    for (const [name, p] of Object.entries(DUO_POSES)) {
      if (sheetFills(p)) continue
      const room = sheetRoom(p)
      const top = p.height - 8 - p.insets.bottom - room
      const [left, right] = [Math.max(8, (p.width - 652) / 2), Math.min(p.width - 8, (p.width + 652) / 2)]
      for (const o of p.occlusions) {
        if (o.y > p.height / 2 || o.x >= right || o.x + o.width <= left) continue
        expect(top, name).toBeGreaterThanOrEqual(o.y + o.height)
      }
      expect(room, name).toBeGreaterThanOrEqual(330)
      // and nothing there to go round
      expect(sheetSpace(p, room + p.insets.bottom), name).toMatchObject({ left: 0, right: 0, deep: 0 })
    }
    // on the open Duo it stands beside the housing
    expect(sheetRoom(flat)).toBe(669 - 8 - 8 - 34)
  })

  it('one the keyboard pushes up goes round the housing, as deep as it reaches', () => {
    expect(sheetSpace(closed, 200)).toEqual({ left: 0, right: 0, deep: 0, foot: 0 })
    expect(sheetSpace(closed, 200, 300)).toMatchObject({ right: 0, deep: 0 })
    expect(sheetSpace(closed, 300, 300)).toMatchObject({ left: 0, right: 82, deep: 174 - 78 })
    // taller than what is left: it stands at the window's top
    expect(sheetSpace(closed, 494, 300)).toMatchObject({ right: 82, deep: 166 })
    expect(sheetSpace(closedLeft, 340, 250)).toMatchObject({ left: 77, right: 0, deep: 74 })
    expect(sheetSpace(flat, 500, 300)).toMatchObject({ left: 0, right: 0, deep: 0 })
  })

  it('ends above a housing at the bottom, unless the keyboard is over it', () => {
    expect(sheetSpace(closedRight, 300)).toMatchObject({ right: 0, foot: 48 })
    expect(sheetSpace(closedRight, 300, 250).foot).toBe(0)
  })
  it('on an iPhone on its side fills the window: its end is above the home indicator, its sides clear of the housing', () => {
    expect(Object.entries(DUO_POSES).filter(([, p]) => sheetFills(p)).map(([name]) => name)).toEqual(['iphoneSide'])
    expect(sheetRoom(iphoneSide)).toBe(402)
    expect(sheetSpace(iphoneSide, 402)).toEqual({ left: 62, right: 62, deep: 0, foot: 20 })
    expect(sheetWidth(iphoneSide)).toBe(750)
    expect(sheetWidth(iphone)).toBe(386)
  })
})

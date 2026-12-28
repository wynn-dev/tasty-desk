import { describe, expect, it } from 'vitest'
import { PANES, barInColumn, barPlace, chooseLayout, clearIn, dragPane, noticesMost, pageIn, panesIn, railed, rowsTop, sheetFills, sheetRoom, sheetSpace, sheetWidth, spaceIn, underBars, type Insets, type LayoutInput, type Rect } from '../lib/layout'
import { TABS } from '../lib/nav'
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

describe('what a tab shows, and where', () => {
  const none: Insets = { top: 0, right: 0, bottom: 0, left: 0 }
  /** the tabs stand at the right of the Duo */
  const rail: Insets = { ...none, right: 84, bottom: 34 }
  const tabs = TABS.map((t) => t.id)
  const at = (w: LayoutInput, tab: (typeof tabs)[number], x: Partial<Parameters<typeof panesIn>[2]> = {}) => panesIn(w, tab, { ticket: false, full: false, sizes: PANES, insets: rail, ...x })
  const inside = (r: Rect, w: LayoutInput) => r.x >= 0 && r.y >= 0 && r.x + r.width <= w.width && r.y + r.height <= w.height
  const apart = (a: Rect, b: Rect) => a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y

  it('one thing at a time on the outer screen and an iPhone, and the ticket is a sheet', () => {
    for (const p of [closed, closedLeft, iphone, iphoneSide])
      for (const tab of tabs)
        for (const ticket of [false, true]) {
          const all = { x: 0, y: 0, width: p.width, height: p.height }
          expect(at(p, tab, { ticket })).toEqual(tab === 'chart' ? { chart: all } : { own: all })
        }
  })

  it('open flat: the tab beside the chart, together the whole window', () => {
    for (const tab of tabs) {
      const { chart, own, sash } = at(flat, tab)
      expect(chart!.width + own!.width, tab).toBe(flat.width)
      expect(apart(chart!, own!)).toBe(true)
      expect(sash).toEqual({ across: false, at: Math.max(chart!.x, own!.x) })
      // the chart leads only on Options
      expect(chart!.x === 0, tab).toBe(tab === 'options')
    }
    expect(at(flat, 'chart').own!.width).toBe(248)
    expect(at(flat, 'portfolio').own!.width).toBe(480)
  })

  it("a ticket on a wide iPad begins below the screen's own buttons, and on the Duo at the top", () => {
    const side = { ...ipad, width: 1376, height: 1032 }
    const l = at(side, 'chart', { ticket: true, insets: { top: 32, right: 0, bottom: 20, left: 0 } }).ticket!
    expect(l.y).toBe(84)
    expect(l.y + l.height).toBe(1032 - 14)
    expect(at(flat, 'chart', { ticket: true }).ticket!.y).toBe(14)
  })
  it('a ticket takes the place of what is beside the chart, clear of the tabs', () => {
    for (const tab of tabs) {
      const p = at(flat, tab, { ticket: true })
      expect(p.ticket!.x + p.ticket!.width).toBeLessThanOrEqual(flat.width - rail.right)
      const under = (tab === 'options' ? p.own : p.chart)!
      expect(under.width, tab).toBe(flat.width)
      // what is under it is told how far it reaches
      expect(clearIn(under, flat, rail, p.ticket).right).toBeGreaterThanOrEqual(flat.width - p.ticket!.x)
    }
  })

  it('half open: one on each side of the fold, never across it', () => {
    for (const p of [book, tabletop])
      for (const ticket of [false, true]) {
        const l = at(p, 'lists', { ticket })
        expect(l.chart).toEqual(p.segments[0])
        expect(ticket ? l.ticket : l.own).toEqual(p.segments[1])
      }
  })

  it('full screen is the chart alone, on whichever tab; half open the other side keeps what it shows', () => {
    for (const p of [flat, upright, ipad]) for (const tab of tabs) expect(at(p, tab, { full: true })).toEqual({ chart: { x: 0, y: 0, width: p.width, height: p.height } })
    for (const p of [book, tabletop])
      for (const tab of tabs) for (const ticket of [false, true]) expect(at(p, tab, { full: true, ticket })).toEqual(at(p, tab, { ticket }))
  })

  it('every pane stays usable, wherever its edge was dragged', () => {
    for (const p of [flat, upright, ipad, { ...ipad, width: 1180, height: 820 }])
      for (const tab of tabs)
        for (const to of [-500, 0, 300, 700, 5000]) {
          const sizes = dragPane(p, tab, PANES, to)
          const { chart, own } = at(p, tab, { sizes })
          for (const r of [chart!, own!]) {
            expect(inside(r, p), `${tab} ${to}`).toBe(true)
            expect(Math.min(r.width, r.height), `${tab} ${to}`).toBeGreaterThanOrEqual(200)
          }
          expect(apart(chart!, own!)).toBe(true)
        }
  })

  it('dragging one tab leaves the others', () => {
    expect(dragPane(flat, 'lists', PANES, 300)).toEqual({ ...PANES, lists: 300 })
    expect(dragPane(upright, 'lists', PANES, 400)).toEqual({ ...PANES, stacked: 400 / upright.height })
  })

  it('a pane is told only what covers it', () => {
    const { own, chart } = at(flat, 'lists')
    expect(clearIn(own!, flat, rail)).toEqual({ ...none, bottom: 34 })
    expect(clearIn(chart!, flat, rail)).toEqual({ ...none, right: 84, bottom: 34 })
  })
})

it('notices take a third of the height, and never less than one with its button', () => {
  expect(noticesMost(678)).toBe(226)
  expect(noticesMost(120)).toBe(56)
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

describe('the bar beside a list', () => {
  const side = { ...ipad, width: 1180, height: 820 }
  it('is the chart\'s alone where the two stand side by side, and the system\'s everywhere else', () => {
    for (const p of [flat, side]) expect(barInColumn(p)).toBe(true)
    for (const p of [closed, closedLeft, upright, ipad, book, tabletop, iphone, iphoneSide]) expect(barInColumn(p)).toBe(false)
  })
  it('stays inside the chart\'s column, clear of the tabs, as low as the system\'s, with room for the symbol, its price and Trade', () => {
    for (const [p, safe] of [[flat, { top: 0, right: 84, bottom: 34, left: 0 }], [side, { top: 74, right: 0, bottom: 20, left: 0 }]] as const)
      for (const { id: tab } of TABS)
        for (const to of [undefined, 0, 5000]) {
          const sizes = to === undefined ? PANES : dragPane(p, tab, PANES, to)
          const chart = panesIn(p, tab, { ticket: false, full: false, sizes, insets: safe }).chart!
          const bar = barPlace(clearIn(chart, p, underBars(safe, false)))
          const [left, right] = [chart.x + bar.left, chart.x + chart.width - bar.right]
          expect(left).toBeGreaterThanOrEqual(chart.x + 8)
          expect(right).toBeLessThanOrEqual(Math.min(chart.x + chart.width, p.width - safe.right) - 8)
          expect(right - left, `${tab} ${to}`).toBeGreaterThanOrEqual(304)
          expect(bar.bottom).toBe(safe.right ? 24 : 20)
        }
  })
})

describe('underBars', () => {
  const duo = { top: 0, right: 84, bottom: 34, left: 0 }
  const pro = { top: 62, right: 0, bottom: 83, left: 0 }
  it('ends a pane above the glass bar, wherever the tabs stand', () => {
    expect(underBars(duo, false)).toEqual({ ...duo, bottom: 84 })
    expect(underBars(pro, false)).toEqual({ ...pro, bottom: 143 })
  })
  it('counts the tabs of an iPhone when a screen is told of the home indicator alone', () => {
    expect(underBars({ ...pro, bottom: 34 }, false, true).bottom).toBe(143)
    expect(underBars(pro, false, true).bottom).toBe(143)
    // the Duo's stand at the right, an iPad's at the top
    expect(underBars(duo, false, true).bottom).toBe(84)
    expect(underBars({ ...pro, right: 0, bottom: 20 }, false).bottom).toBe(80)
  })
  it('leaves Search its field below the bar in a rail window, where the tabs are no part of that row', () => {
    expect(underBars(duo, false, true, true).bottom).toBe(84 + 56)
    expect(underBars(duo, true, true, true).bottom).toBe(underBars(duo, true).bottom)
    expect(underBars(pro, false, true, true).bottom).toBe(143)
  })
  it('starts rows at the top where the tabs stand at the right, under the navigation bar elsewhere', () => {
    expect(railed(duo)).toBe(true)
    expect(rowsTop(duo, 54)).toBe(14)
    expect(rowsTop({ ...duo, top: 24 }, 54)).toBe(24)
    expect(railed(pro)).toBe(false)
    expect(rowsTop(pro, 116)).toBe(116)
  })
  it('gives a full screen chart the height down to the home indicator', () => {
    expect(underBars({ ...pro, bottom: 34 }, true)).toEqual({ ...pro, bottom: 16 })
  })
})

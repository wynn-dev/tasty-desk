// The strikes as they are painted: a strike's figures stand on the very line of
// its own bid and ask, wherever the price is.
import type { ChainExpiration, ChainStrike, OptionChain } from '@tasty-desk/core/types'
import { beforeEach, expect, it, vi } from 'vitest'
import { ChainGrid, type ChainGridProps } from '../app/chain/Grid'
import { CHAIN_ROW, fitColumns } from '../lib/chain'
import { mount } from './hooks'

const world = vi.hoisted(() => ({
  spot: 685,
  /** text painted, with the top of its paragraph */
  texts: [] as { text: string; x: number; y: number }[],
  boxes: [] as { x: number; y: number; w: number; h: number }[]
}))
vi.mock('react', async (real) => ({ ...(await real<object>()), ...(await import('./hooks')).hooks, useContext: () => true, memo: (f: unknown) => f }))
vi.mock('one/values', async () => {
  const { createStore } = await import('../lib/store')
  const { hooks } = await import('./hooks')
  return { useValue: (v: number) => hooks.useMemo(() => createStore(v), []) }
})
vi.mock('one/gestures', () => ({ Gestures: { exclusive() {}, longPress() {}, tap() {} }, useGesture: () => null }))
vi.mock('one/ui', () => {
  const paint = () => ({ setAntiAlias() {}, setColor() {}, setStyle() {}, setStrokeWidth() {}, setStrokeJoin() {}, setStrokeCap() {}, setAlphaf() {} })
  const rect = (x: number, y: number, w: number, h: number) => ({ x, y, w, h })
  return {
    Canvas: 'canvas',
    Scroll: 'div',
    Drawing: {
      Paint: paint,
      Color: (c: string) => c,
      XYWHRect: rect,
      RRectXY: (r: object) => r,
      ParagraphBuilder: {
        Make: ({ textStyle }: { textStyle: { fontSize: number } }) => {
          let text = ''
          return {
            addText: (t: string) => void (text = t),
            dispose() {},
            build: () => ({
              layout() {},
              dispose() {},
              getHeight: () => textStyle.fontSize * 1.2,
              getMaxIntrinsicWidth: () => text.length * textStyle.fontSize * 0.6,
              paint: (_: unknown, x: number, y: number) => void world.texts.push({ text, x, y })
            })
          }
        }
      },
      PathBuilder: { Make: () => ({ moveTo: () => ({ lineTo() {} }), build: () => ({ dispose() {} }), dispose() {} }) }
    }
  }
})
vi.mock('../app/size', () => ({ useSize: () => ({ w: 402, h: 12 * 37 }) }))
vi.mock('../app/theme', async () => ({ useGridMode: () => 'canvas', usePalette: () => ({}) }))
vi.mock('../app/visible', () => ({ ScreenShown: {} }))
vi.mock('../app/grid/openAt', () => ({ useOpenAt: () => ({ props: {}, move() {}, tapped() {} }) }))
vi.mock('../app/chain/ground', () => ({ SIGMAS: [], useGround: () => ({ current: { zones: [], levels: [] } }) }))
vi.mock('../app/chain/sideChart', () => ({ paintBars: () => 0, useSideBars: () => ({ bars: { current: [] }, changed: { get: () => 0 } }) }))
vi.mock('../lib/analytics', () => ({ spotOf: () => world.spot }))
vi.mock('../lib/data', () => ({ account: {} }))
vi.mock('../lib/useOrders', () => ({ useOrders: () => ({ working: [] }) }))
vi.mock('../lib/store', async (real) => ({ ...(await real<object>()), useStore: (s: { get(): unknown }) => s.get() }))
vi.mock('../lib/quotes', () => {
  const none = { get: () => 0, subscribe: () => () => {} }
  return { quoteTick: none, freshTick: none, useFresh: () => true, isFresh: () => true, useQuote: () => undefined, getQuote: (s: string) => ({ bid: Number(s.slice(1)) + 0.11, ask: Number(s.slice(1)) + 0.22 }) }
})

const rows = Array.from({ length: 12 }, (_, i) => 710 - 5 * i).map((k) => ({ strike: k, call: `C${k}`, put: `P${k}`, callStreamer: `c${k}`, putStreamer: `p${k}` }) as ChainStrike)

/** What the screen paints at this text size, in the table's own points. */
function painted(text: number) {
  const props = {
    chain: { underlying: 'SPY' } as OptionChain,
    exp: { t: 0.02 } as unknown as ChainExpiration,
    rows,
    fit: fitColumns([], 402, 710, text),
    side: 0,
    beside: false,
    marks: new Map(),
    openKey: 'SPY',
    foot: 0,
    spotSym: 'SPY',
    draft: { legs: [] },
    onStage() {},
    onAway() {}
  } as unknown as ChainGridProps
  const chain = ChainGrid(props) as { type: (p: ChainGridProps) => unknown }
  const canvas = mount(chain.type, props)
  canvas.render()
  const table = canvas.shown[0] as { type: (p: unknown) => unknown; props: unknown }
  const grid = mount(table.type, table.props)
  grid.render()
  world.texts = []
  world.boxes = []
  const { draw } = grid.find((e) => e.type === 'canvas')!.props as { draw: (c: unknown) => void }
  const kept = (r: (typeof world.boxes)[number]) => void world.boxes.push(r)
  draw({ save() {}, restore() {}, scale() {}, translate() {}, drawRect() {}, drawRRect: kept, drawLine() {}, drawPath() {} })
}

beforeEach(() => void (world.spot = 685))

it('paints every strike on the line of its own bid and ask, wherever the price is', () => {
  for (const text of [1, 1.35, 2])
    for (world.spot = 702; world.spot > 676; world.spot -= 0.37) {
      painted(text)
      const at = (t: string) => world.texts.filter((x) => x.text === t).map((x) => x.y)
      let seen = 0
      for (const { strike: k } of rows) {
        const own = at(String(k))
        if (!own.length) continue
        seen++
        const [bids, asks] = [at((k + 0.11).toFixed(2)), at((k + 0.22).toFixed(2))]
        expect([...bids, ...asks], `${k} with the price at ${world.spot}`).toEqual([own[0], own[0], own[0], own[0]])
      }
      expect(seen).toBeGreaterThan(4)
    }
})

it('paints the price between two strikes, over neither', () => {
  let tags = 0
  for (world.spot = 702; world.spot > 676; world.spot -= 0.37) {
    painted(1)
    const [tag] = world.boxes
    if (!tag) continue
    tags++
    for (let r = 0; r < rows.length; r++) {
      const middle = (r + 0.5) * CHAIN_ROW
      expect(Math.abs(tag.y + tag.h / 2 - middle)).toBeGreaterThanOrEqual(tag.h / 2 + 6)
      expect(tag.y + tag.h / 2 > middle).toBe(rows[r].strike > world.spot)
    }
  }
  expect(tags).toBeGreaterThan(60)
})

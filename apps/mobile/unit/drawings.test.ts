import { ChartEngine, type Bar, type Drawing } from '@tasty-desk/charts'
import { ERR } from '@tasty-desk/protocol'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The server, the phone's storage and the connection: they outlive the app.
const world = vi.hoisted(() => ({
  disk: new Map<string, string>(),
  server: new Map<string, { rev: number; value: { drawings: unknown[] } }>(),
  online: true,
  serverId: 'srv1',
  refuse: null as null | { code: string; message: string },
  bus: new Map<string, Set<(p: unknown) => void>>()
}))
vi.mock('../lib/persist', () => ({
  readJson: (k: string) => (world.disk.has(k) ? JSON.parse(world.disk.get(k)!) : undefined),
  writeJson: (k: string, v: unknown) => void world.disk.set(k, JSON.stringify(v))
}))
vi.mock('../lib/conn', () => ({
  conn: { get: () => ({ state: world.online ? 'ready' : 'connecting', pairing: { serverId: world.serverId } }) },
  getClient: () => ({ server: world.online ? { id: world.serverId } : null }),
  onServer: (name: string, cb: (p: unknown) => void) => {
    if (!world.bus.has(name)) world.bus.set(name, new Set())
    world.bus.get(name)!.add(cb)
    return () => world.bus.get(name)!.delete(cb)
  },
  call: vi.fn(async (method: string, p: { key: string; keys: string[]; value: { drawings: unknown[] }; baseRev: number }) => {
    // the class the app under test loaded
    const { RpcError } = await import('@tasty-desk/protocol')
    if (!world.online) throw new RpcError(ERR.notConnected, 'Not connected')
    await new Promise((r) => setTimeout(r, 20))
    if (!world.online) throw new RpcError(ERR.connectionLost, 'Connection lost')
    const key = p.key ?? p.keys[0]
    const entry = world.server.get(key)
    if (method === 'state.get') return { entries: entry ? [{ key, ...structuredClone(entry) }] : [] }
    if (method !== 'state.set') throw new Error(method)
    if (world.refuse) throw new RpcError(world.refuse.code, world.refuse.message)
    const rev = entry?.rev ?? 0
    if (rev !== p.baseRev) throw new RpcError(ERR.conflict, 'State changed')
    const next = { rev: rev + 1, value: structuredClone(p.value) }
    world.server.set(key, next)
    return { key, ...next }
  })
}))

function seed(drawings: Drawing[]) {
  const rev = (world.server.get('chart/SPY')?.rev ?? 0) + 1
  world.server.set('chart/SPY', { rev, value: { drawings } })
}

type Lib = typeof import('../lib/drawings')
let lib: Lib
const emit = (name: string, p?: unknown) => [...(world.bus.get(name) ?? [])].forEach((cb) => cb(p))
const settle = () => vi.advanceTimersByTimeAsync(200)

async function launchApp() {
  world.bus.clear()
  vi.resetModules()
  lib = await import('../lib/drawings')
}

const T0 = Date.UTC(2026, 2, 2, 14, 30) / 1000
const BARS: Bar[] = Array.from({ length: 300 }, (_, i) => ({ time: T0 + i * 60, open: 100, high: 101, low: 99, close: 100 + Math.sin(i / 9), volume: 10 }))
const line = (id: string, price = 100): Drawing => ({ id, type: 'hline', points: [{ time: T0 + 6000, price }] })

/** What ChartPanel does with an engine: a new one per symbol, interval and mount. */
function openChart(symbol = 'SPY', interval = '1m') {
  const engine = new ChartEngine({ symbol, interval })
  engine.setBars(BARS)
  engine.resize(600, 400)
  const refused = vi.fn()
  const drawings = lib.bindDrawings(engine, symbol, refused)
  engine.on({ onDrawingsChange: drawings.save })
  return { engine, refused, close: drawings.stop, save: drawings.save }
}
type Chart = ReturnType<typeof openChart>

const touch = (type: 'pointer-down' | 'pointer-move' | 'pointer-up', y: number) => ({ type, x: 200, y, pointer: 'touch' as const, time: 0 })
const drag = (c: Chart, lift: boolean) => {
  const y = c.engine.mainScale.toY(c.engine.getDrawings()[0]!.points[0]!.price)
  c.engine.handleGesture(touch('pointer-down', y))
  c.engine.handleGesture(touch('pointer-move', y + 50))
  if (lift) c.engine.handleGesture(touch('pointer-up', y + 50))
}

beforeEach(async () => {
  vi.useFakeTimers()
  world.disk.clear()
  world.server.clear()
  Object.assign(world, { online: true, serverId: 'srv1', refuse: null })
  await launchApp()
})
afterEach(() => vi.useRealTimers())

describe('no way out of a chart loses a drawing', () => {
  const edits: Record<string, (c: Chart) => void> = {
    'a new line': (c) => c.engine.addDrawing(line('new', 100.5)),
    'a new line drawn by hand': (c) => {
      c.engine.setDrawingTool('hline')
      c.engine.handleGesture(touch('pointer-down', 200))
      c.engine.handleGesture(touch('pointer-up', 200))
    },
    'a moved line': (c) => drag(c, true),
    'a line still under the finger': (c) => drag(c, false),
    'the words of a note': (c) => c.engine.updateDrawing('note', { text: 'Sold half here' }),
    'one line removed': (c) => c.engine.removeDrawing('old'),
    'Remove all': (c) => {
      c.engine.setDrawings([])
      c.save()
    }
  }
  /** Each leaves within a frame of the edit, and comes back to the same symbol. */
  const ways: Record<string, (c: Chart) => Chart | Promise<Chart>> = {
    'another tab and back': (c) => (c.close(), openChart()),
    'full screen': (c) => {
      // the new chart can be up before the old one is gone
      const next = openChart()
      c.close()
      return next
    },
    'another interval': (c) => (c.close(), openChart('SPY', '15m')),
    'another symbol and back': (c) => {
      c.close()
      openChart('QQQ').close()
      return openChart()
    },
    'folding the phone': (c) => (c.close(), openChart()),
    'closing the app': async () => {
      await launchApp()
      return openChart()
    },
    'losing the server, then closing the app': async (c) => {
      world.online = false
      await settle()
      c.close()
      await launchApp()
      const next = openChart()
      await settle()
      world.online = true
      emit('ready')
      return next
    }
  }
  const table = Object.keys(edits).flatMap((edit) => Object.keys(ways).map((way) => [edit, way] as const))

  it.each(table)('%s, then %s', async (edit, way) => {
    seed([line('old'), { id: 'note', type: 'text', points: [{ time: T0 + 9000, price: 99.5 }], text: 'Note' }])
    const chart = openChart()
    await settle()
    expect(chart.engine.getDrawings()).toHaveLength(2)
    edits[edit]!(chart)
    // (an app that is killed under a moving finger never hears where it was let go)
    if (edit === 'a line still under the finger' && way === 'closing the app') chart.save()
    const made = chart.engine.getDrawings()
    const next = await ways[way]!(chart)
    expect(next.engine.getDrawings()).toEqual(made)
    await settle()
    expect(next.engine.getDrawings()).toEqual(made)
    expect(world.server.get('chart/SPY')?.value.drawings).toEqual(made)
    expect(chart.refused).not.toHaveBeenCalled()
  })
})

it('sends an edit at once, and the latest one after that', async () => {
  const { call } = await import('../lib/conn')
  const c = openChart()
  await settle()
  vi.mocked(call).mockClear()
  for (const text of ['B', 'Bo', 'Bou', 'Boug', 'Bought']) {
    if (!c.engine.getDrawings().length) c.engine.addDrawing({ ...line('n'), type: 'text', text })
    else c.engine.updateDrawing('n', { text })
  }
  await settle()
  expect(vi.mocked(call)).toHaveBeenCalledTimes(2)
  expect(world.server.get('chart/SPY')?.value.drawings).toMatchObject([{ text: 'Bought' }])
})

it("keeps both devices' edits when this phone was away", async () => {
  seed([line('a'), line('b'), line('c'), line('d')])
  const c = openChart()
  await settle()
  world.online = false
  c.engine.removeDrawing('a')
  c.engine.updateDrawing('b', { points: [{ time: T0, price: 90 }] })
  c.engine.addDrawing(line('mine'))
  // meanwhile, elsewhere: c removed, d moved, one drawn
  seed([line('a'), line('b'), line('d', 110), line('theirs')])
  world.online = true
  emit('ready')
  await settle()
  const want = [line('b', 90), line('d', 110), line('theirs'), line('mine')].map((d) => (d.id === 'b' ? { ...d, points: [{ time: T0, price: 90 }] } : d))
  expect(c.engine.getDrawings()).toEqual(want)
  expect(world.server.get('chart/SPY')?.value.drawings).toEqual(want)
})

it('shows what another device draws, even under a moving finger', async () => {
  seed([line('old')])
  const c = openChart()
  await settle()
  drag(c, false)
  const moved = c.engine.getDrawings()[0]!
  seed([line('old'), line('theirs')])
  emit('userState', { key: 'chart/SPY', ...world.server.get('chart/SPY') })
  expect(c.engine.getDrawings()).toEqual([moved, line('theirs')])
  c.engine.handleGesture(touch('pointer-up', 0))
  await settle()
  expect(world.server.get('chart/SPY')?.value.drawings).toEqual([moved, line('theirs')])
})

it('takes an edit back only with a reason', async () => {
  const c = openChart()
  await settle()
  world.refuse = { code: ERR.badRequest, message: 'Too many drawings for one symbol' }
  c.engine.addDrawing(line('new'))
  await settle()
  expect(c.engine.getDrawings()).toEqual([])
  expect(c.refused).toHaveBeenCalledExactlyOnceWith('The server refused the change: Too many drawings for one symbol')
  world.refuse = null
  // over the limit: refused here, whether or not the server is there
  world.online = false
  c.engine.addDrawing({ ...line('big'), text: 'x'.repeat(300_000) })
  expect(c.engine.getDrawings()).toEqual([])
  expect(c.refused).toHaveBeenLastCalledWith('SPY has as many drawings as it can keep. Remove some first.')
})

it('tries again when the server did not answer', async () => {
  const c = openChart()
  await settle()
  world.refuse = { code: ERR.timeout, message: 'Timed out' }
  c.engine.addDrawing(line('new'))
  await settle()
  expect(c.engine.getDrawings()).toEqual([line('new')])
  world.refuse = null
  await vi.advanceTimersByTimeAsync(6000)
  expect(world.server.get('chart/SPY')?.value.drawings).toEqual([line('new')])
})

it("never sends one server's drawings to another", async () => {
  world.online = false
  const c = openChart()
  c.engine.addDrawing(line('first'))
  Object.assign(world, { online: true, serverId: 'srv2' })
  emit('ready')
  await settle()
  expect(c.engine.getDrawings()).toEqual([])
  expect(world.server.get('chart/SPY')?.value.drawings).toBeUndefined()
})

it('retries a stale revision with the entire newer document, including unknown fields', async () => {
  seed([line('old')])
  const c = openChart()
  await settle()
  c.engine.addDrawing(line('mine'))
  // The other write won the race before its event reached this connection.
  const newer = { v: 2, indicators: [{ type: 'ema', future: true }], unknown: { a: [1, null] } }
  const unknown = { id: 'later', type: 'future-tool' }
  world.server.set('chart/SPY', { rev: 2, value: { ...newer, drawings: [line('theirs'), unknown] } })
  await settle()
  const drawings = [line('theirs'), line('mine')]
  expect(world.server.get('chart/SPY')).toEqual({ rev: 3, value: { ...newer, drawings: [...drawings, unknown] } })
  emit('userState', { key: 'chart/SPY', rev: 2, value: { drawings: [] } })
  expect(c.engine.getDrawings()).toEqual(drawings)
  expect(c.refused).not.toHaveBeenCalled()
})

it('creates a chart the desktop can open when the phone draws first', async () => {
  const c = openChart()
  c.engine.addDrawing(line('first'))
  await settle()
  expect(world.server.get('chart/SPY')?.value).toEqual({
    v: 1, seriesType: 'candles', priceMode: 'normal', showVolume: true, indicators: [], panes: [3], drawings: [line('first')]
  })
})

it('a drawing the server does not have after a second says that it waits, until it has it', async () => {
  seed([line('old')])
  const c = openChart()
  const waits = vi.spyOn(c.engine, 'setWaiting')
  const last = () => [...(waits.mock.lastCall?.[0] ?? [])]
  await settle()
  // sent at once: nothing to say
  c.engine.addDrawing(line('quick'))
  await vi.advanceTimersByTimeAsync(3000)
  expect(waits.mock.calls.every(([ids]) => !ids.size)).toBe(true)
  world.online = false
  c.engine.addDrawing(line('new'))
  await vi.advanceTimersByTimeAsync(900)
  expect(last()).toEqual([])
  await vi.advanceTimersByTimeAsync(200)
  expect(last()).toEqual(['new'])
  world.online = true
  emit('ready')
  await settle()
  expect(last()).toEqual([])
})

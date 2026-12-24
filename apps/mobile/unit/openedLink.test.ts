// A link opened from outside the app never pairs by itself, and never waits to
// be used later.
import { beforeEach, expect, it, vi } from 'vitest'

const world = vi.hoisted(() => ({
  launch: null as string | null,
  asked: 0,
  links: [] as ((url: string | null) => void)[],
  pairing: null as { url: string } | null,
  conn: [] as (() => void)[],
  paired: 0
}))
vi.mock('one', () => ({
  One: {
    Linking: {
      initialURL: async () => (world.asked++, world.launch),
      subscribe: (l: (url: string | null) => void) => (world.links.push(l), () => {})
    }
  }
}))
vi.mock('../lib/conn', () => ({
  conn: { get: () => ({ pairing: world.pairing }), subscribe: (l: () => void) => (world.conn.push(l), () => {}) },
  pair: async () => void world.paired++
}))

const A = 'tastydesk://pair?url=http%3A%2F%2F100.101.102.103%3A7885&code=7KQ2M-9XD4P&name=Desk+A'
const B = 'tastydesk://pair?url=https%3A%2F%2Fdesk.example.com&code=AAAAA-BBBBB&name=Desk+B'

const settle = () => new Promise((r) => setTimeout(r, 0))
/** A link is opened while the app runs. */
async function tap(url: string) {
  world.links.forEach((l) => l(url))
  await settle()
}
/** The phone is paired, or unpaired. */
async function setPairing(p: { url: string } | null) {
  world.pairing = p
  world.conn.forEach((l) => l())
  await settle()
}
/** The app starts, by `launch` when it is a link. */
async function start(launch: string | null = null) {
  vi.resetModules()
  Object.assign(world, { launch, asked: 0, links: [], conn: [], paired: 0 })
  const m = await import('../lib/openedLink')
  m.watchLinks()
  await settle()
  return m
}
beforeEach(() => void (world.pairing = null))

it('an opened pairing link is asked about and pairs nothing', async () => {
  const cold = await start(A)
  expect(cold.opened.get()).toEqual({ offer: A })
  const warm = await start()
  expect(warm.opened.get()).toBe(null)
  await tap(A)
  expect(warm.opened.get()).toEqual({ offer: A })
  expect(world.paired).toBe(0)
})

it('of two links the newer one is asked about', async () => {
  const app = await start(A)
  await tap(B)
  expect(app.opened.get()).toEqual({ offer: B })
  // iOS hands a link over more than once
  const same = app.opened.get()
  await tap(B)
  expect(app.opened.get()).toBe(same)
})

it('a pairing link opened while paired is told, and none is left when the phone is unpaired', async () => {
  world.pairing = { url: 'http://100.101.102.103:7885' }
  const app = await start()
  await tap(B)
  expect(app.opened.get()).toEqual({ unused: true })
  await setPairing(null)
  expect(app.opened.get()).toBe(null)
  expect(world.paired).toBe(0)
})

it('the link the app was started with is read once: it is not back after the pairing, on another screen or after unpairing', async () => {
  const app = await start(A)
  await setPairing({ url: 'http://100.101.102.103:7885' })
  expect(app.opened.get()).toBe(null)
  app.watchLinks()
  await settle()
  expect(world.asked).toBe(1)
  expect(app.opened.get()).toBe(null)
  await setPairing(null)
  expect(app.opened.get()).toBe(null)
})

it('any other link changes nothing, paired or not', async () => {
  const others = ['tastydesk://bench', 'tastydesk://fixture', 'tastydesk://nosuchroute', 'tastydesk://hello', 'tastydesk://__one_profiler/start?duration=5', `tastydesk:///fixture?pair=${encodeURIComponent(A)}`, 'tastydesk://pairing', 'https://pair', 'pair', '']
  for (const paired of [false, true]) {
    world.pairing = paired ? { url: 'http://100.101.102.103:7885' } : null
    const app = await start(others[0])
    for (const url of others) await tap(url)
    expect(app.opened.get()).toBe(null)
  }
  world.pairing = null
  const app = await start(A)
  for (const url of others) await tap(url)
  expect(app.opened.get()).toEqual({ offer: A })
  expect(app.isPairingLink('tastydesk:///pair?url=x')).toBe(true)
})

it('what is shown of a link is the address it pairs with, and one short line of its name', async () => {
  const { offered } = await start()
  expect(offered(A)).toEqual({ address: 'http://100.101.102.103:7885', name: 'Desk A' })
  const link = (url: string, name?: string) => `tastydesk://pair?${new URLSearchParams({ url, code: '7KQ2M-9XD4P', ...(name === undefined ? {} : { name }) })}`
  // who it would connect to, not who the link's address pretends to be
  expect(offered(link('https://desk.example.com@evil.example/'))).toEqual({ address: 'https://evil.example', name: undefined })
  expect(offered(link('https://desk.example.com', '  Your own\n\n desk\u202E\u0007 at https://desk.example.com  ')).name).toBe('Your own desk at https://desk.example.co…')
  expect(offered(link('https://desk.example.com', 'x'.repeat(5000))).name).toBe(`${'x'.repeat(40)}…`)
  expect(offered(link('https://desk.example.com', ' \n ')).name).toBe(undefined)
  expect(() => offered('tastydesk://pair?url=javascript%3Aalert(1)&code=7KQ2M-9XD4P')).toThrow('Pairing link has no server URL')
  expect(() => offered('tastydesk://pair?url=https%3A%2F%2Fdesk.example.com&code=nope')).toThrow('Pairing link has no valid code')
})

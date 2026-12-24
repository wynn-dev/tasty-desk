import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { generateDeviceKey, softwareSigner, TastyDeskClient, USER_STATE_MAX_VALUE_BYTES, type UserStateEntry } from '@tasty-desk/protocol'
import { afterEach, expect, it, vi } from 'vitest'
import { WebSocketServer } from 'ws'
import { startSimServer } from '../scripts/sim-server.mjs'
import { UserStateSync } from '../src/main/userState'

vi.mock('electron', () => ({ app: { getVersion: () => '0' } }))
vi.mock('../src/main/settings', () => ({ store: {} }))
const { pinnedSocket } = await import('../src/main/serverLink')

const cleanup: (() => unknown)[] = []
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f()
  vi.restoreAllMocks()
})
const poll = <T>(read: () => T) => expect.poll(read, { timeout: 10_000 })
const MB = 1024 * 1024
/** as large as one value may be (its JSON has two quotes) */
const big = (c: string) => c.repeat(USER_STATE_MAX_VALUE_BYTES - 2)

/** A client on the Mac app's own socket; `frames` are the sizes of what it received. */
async function mac(url: string, deviceId?: string) {
  const k = await generateDeviceKey()
  const frames: number[] = []
  const client = new TastyDeskClient({
    url,
    deviceId,
    signer: await softwareSigner(k.privateKeyPkcs8, k.publicKey),
    client: { name: 'Mac', version: '0', platform: 'darwin' },
    createSocket: (u) => {
      const ws = pinnedSocket(u)
      ;(ws as unknown as import('ws').WebSocket).on('message', (d: Buffer) => frames.push(d.length))
      return ws
    }
  })
  const drops: unknown[] = []
  client.on('state', (s) => s.state === 'offline' && s.closeCode !== undefined && drops.push(s))
  cleanup.push(() => client.close())
  return { client, frames, drops }
}

function syncOf(entries: UserStateEntry[] = [], pending: string[] = []) {
  const sync = new UserStateSync({ entries, pending }, () => {}, () => {})
  cleanup.push(() => sync.detach())
  return { sync, value: (key: string) => sync.all().find((e) => e.key === key)?.value }
}

async function sim() {
  const server = await startSimServer()
  cleanup.push(() => server.stop())
  const other = (await mac(server.url)).client
  await other.pair(server.pair('read').code, 'Other')
  const me = await mac(server.url)
  await me.client.pair(server.pair('read').code, 'Mac')
  return { other, me }
}

it('gets more than 4 MB of saved state, in parts well under 1 MB, on one connection', async () => {
  const { other, me } = await sim()
  const keys: string[] = []
  for (let i = 0; i < 20; i++) {
    keys.push(`chart/BIG${i}`, `chart/SMALL${i}`)
    await other.call('state.set', { key: `chart/BIG${i}`, value: big('x') })
    await other.call('state.set', { key: `chart/SMALL${i}`, value: { i } })
  }
  // Deleted on the server while this Mac was away.
  const gone = await other.call('state.set', { key: 'chart/GONE', value: 1 })
  await other.call('state.delete', { key: 'chart/GONE' })

  const { sync, value } = syncOf([gone])
  sync.attach(me.client)
  await poll(() => sync.all().map((e) => e.key).sort()).toEqual(keys.sort())
  expect(value('chart/BIG19')).toBe(big('x'))
  expect(value('chart/SMALL7')).toEqual({ i: 7 })
  expect(me.frames.reduce((a, b) => a + b)).toBeGreaterThan(4 * MB)
  expect(Math.max(...me.frames)).toBeLessThan(0.6 * MB)
  expect(me.drops).toEqual([])

  // Apps up to 0.2.2 ask for everything at once: refused, but still connected.
  await expect(me.client.call('state.get', {})).rejects.toThrow(/Too much saved state/)
  expect(me.client.state).toBe('ready')
  for (let i = 5; i < 20; i++) await other.call('state.delete', { key: `chart/BIG${i}` })
  const all = await me.client.call('state.get', {})
  expect(all.entries).toHaveLength(25)
  expect(all.next).toBeUndefined()
  expect(me.drops).toEqual([])
}, 30_000)

it('keeps what another device changes between two parts', async () => {
  const { other, me } = await sim()
  const start: UserStateEntry[] = []
  for (const k of ['b', 'c', 'd', 'e', 'f', 'g']) start.push(await other.call('state.set', { key: `k/${k}`, value: big(k) }))

  const call = me.client.call.bind(me.client) as (...a: unknown[]) => Promise<any>
  let parts = 0
  vi.spyOn(me.client, 'call').mockImplementation((async (...a: unknown[]) => {
    const part = await call(...a)
    if (a[0] === 'state.get' && ++parts === 1) {
      const got = part.entries.map((e: UserStateEntry) => e.key)
      expect(got).toContain('k/b')
      expect(got).not.toContain('k/f')
      await other.call('state.set', { key: 'k/a', value: 'new, already passed' })
      await other.call('state.set', { key: 'k/b', value: 'changed, already passed' })
      await other.call('state.set', { key: 'k/f', value: 'changed, still to come' })
      await other.call('state.delete', { key: 'k/g' })
      await other.call('state.set', { key: 'k/h', value: 'new, still to come' })
      // This Mac hears of all of it before it handles the part it already has.
      await poll(() => value('k/h')).toBe('new, still to come')
    }
    return part
  }) as never)
  const { sync, value } = syncOf(start)
  sync.attach(me.client)
  await poll(() => parts).toBeGreaterThan(1)
  await poll(() => value('k/g')).toBeUndefined()
  await new Promise((r) => setTimeout(r, 200))
  expect(Object.fromEntries(sync.all().map((e) => [e.key, e.value]))).toEqual({
    'k/a': 'new, already passed',
    'k/b': 'changed, already passed',
    'k/c': big('c'),
    'k/d': big('d'),
    'k/e': big('e'),
    'k/f': 'changed, still to come',
    'k/h': 'new, still to come'
  })
}, 30_000)

it('a part read before a deletion does not bring the key back', async () => {
  let answer!: (r: unknown) => void
  const on = new Map<string, (v: unknown) => void>()
  const client = {
    state: 'ready',
    hasFeature: () => true,
    on: (name: string, cb: (v: unknown) => void) => (on.set(name, cb), () => {}),
    call: () => new Promise((r) => (answer = r))
  }
  const entry = (key: string, rev: number) => ({ key, value: rev, rev, updatedAt: '' })
  const { sync } = syncOf([entry('a', 1)])
  sync.attach(client as never)
  // Both arrive in one read of the socket: the event is handled first.
  answer({ entries: [entry('a', 1), entry('b', 2)], rev: 2 })
  on.get('userState')!({ ...entry('a', 3), value: null, deleted: true })
  await poll(() => sync.all().map((e) => e.key)).toEqual(['b'])
  on.get('userState')!(entry('a', 4))
  expect(sync.all().map((e) => e.key)).toEqual(['b', 'a'])
})

/** What a 0.2.2 server does: no `state.parts`, and everything in one answer whatever the params. */
async function oldServer(entries: UserStateEntry[]) {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' })
  await once(wss, 'listening')
  const seen = { connects: 0, asked: [] as unknown[], saved: [] as string[] }
  wss.on('connection', (ws) => {
    seen.connects++
    const send = (m: unknown) => ws.send(JSON.stringify(m))
    ws.on('error', () => {})
    ws.on('message', (d) => {
      const m = JSON.parse(String(d))
      if (m.t === 'auth') send({ t: 'ready', protocol: 2, device: { id: 'dev', name: 'Mac', permissions: ['read'] }, status: {}, heartbeatMs: 15_000, features: ['watchlists'] })
      if (m.method === 'state.get') {
        seen.asked.push(m.params)
        send({ t: 'res', id: m.id, ok: true, result: { entries, rev: 100 } })
      }
      if (m.method === 'state.set') {
        seen.saved.push(m.params.key)
        send({ t: 'res', id: m.id, ok: true, result: { key: m.params.key, value: m.params.value, rev: 101, updatedAt: '' } })
      }
    })
    send({ t: 'hello', protocol: 2, minProtocol: 2, server: { id: 's', name: 'Old', version: '0.2.2' }, nonce: 'n' })
  })
  cleanup.push(() => {
    for (const c of wss.clients) c.terminate()
    wss.close()
  })
  return { url: `http://127.0.0.1:${(wss.address() as AddressInfo).port}`, seen, tell: (e: UserStateEntry) => wss.clients.forEach((c) => c.send(JSON.stringify({ t: 'evt', name: 'userState', data: e }))) }
}
const entries = (n: number) => Array.from({ length: n }, (_, i) => ({ key: `k/${i}`, value: big('x'), rev: i + 1, updatedAt: '' }))
const edit = { key: 'k/mine', value: 'edited offline', rev: 0, updatedAt: '' }

it('asks a 0.2.2 server for everything, once', async () => {
  const old = await oldServer(entries(10))
  const me = await mac(old.url, 'dev')
  const { sync } = syncOf([{ key: 'k/gone', value: 1, rev: 5, updatedAt: '' }, edit], ['k/mine'])
  sync.attach(me.client)
  me.client.connect()
  await poll(() => sync.all().map((e) => e.key).sort()).toEqual([...entries(10).map((e) => e.key), 'k/mine'].sort())
  await poll(() => sync.pendingKeys()).toEqual([])
  expect(old.seen).toEqual({ connects: 1, asked: [{}], saved: ['k/mine'] })
})

it('stays connected to a 0.2.2 server with more saved than the Mac takes', async () => {
  const old = await oldServer(entries(20))
  const me = await mac(old.url, 'dev')
  const { sync, value } = syncOf([edit], ['k/mine'])
  sync.attach(me.client)
  me.client.connect()
  // Two tries cost the connection; the third connection stays, and still saves and hears changes.
  await poll(() => sync.pendingKeys()).toEqual([])
  old.tell({ key: 'k/live', value: 'live', rev: 200, updatedAt: '' })
  await poll(() => value('k/live')).toBe('live')
  await new Promise((r) => setTimeout(r, 1500))
  expect(me.client.state).toBe('ready')
  expect(old.seen).toEqual({ connects: 3, asked: [{}, {}], saved: ['k/mine'] })
}, 20_000)

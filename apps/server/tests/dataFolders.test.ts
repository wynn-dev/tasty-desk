import { Database } from 'bun:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { TastyDeskClient } from '@tasty-desk/protocol'
import { REMOVED_BY_UPGRADE } from '../src/auth'
import { Store } from '../src/db'
import { IntentStore } from '../src/orders/intents'
import { DB_FILE, LOCK_FILE, RUNTIME_FILE } from '../src/paths'
import { limitBuy } from './fakeBroker'
import { makeSigner, newClient, waitFor } from './helpers'

// Real server processes, as an owner starts them. The live ones have no
// tastytrade login, so they never connect to it: everything here is loopback.
// TDSRV_BIN=<path> runs the same tests against a compiled tdsrv.

const CMD = process.env.TDSRV_BIN ? [resolve(process.env.TDSRV_BIN)] : [process.execPath, resolve(import.meta.dir, '../src/cli.ts')]
const SIM = '--simulator'

let root: string
let running: Run[]
let clients: TastyDeskClient[]

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'tdsrv-folders-'))
  running = []
  clients = []
})
afterEach(async () => {
  for (const c of clients) c.close()
  await Promise.all(running.map((r) => r.end('SIGKILL')))
  rmSync(root, { recursive: true, force: true })
})

const cfg = () => join(root, 'cfg')
const data = (...p: string[]) => join(root, 'data', ...p)
const env = { ...process.env, TDSRV_HOME: '', TASTY_FORCE_READONLY: '', TDSRV_MASTER_KEY: '', TDSRV_MASTER_KEY_FILE: '' }

async function tdsrv(...args: string[]) {
  const p = Bun.spawn([...CMD, '--config', cfg(), ...args], { env, stdout: 'pipe', stderr: 'pipe', stdin: 'ignore' })
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
  return { code, out, err, all: out + err }
}
async function ok(...args: string[]) {
  const r = await tdsrv(...args)
  if (r.code) throw new Error(`tdsrv ${args.join(' ')}: ${r.all}`)
  return r
}
const init = (e = 'production', ...args: string[]) => ok('init', '--env', e, '--port', '0', '--data', data(), '--yes', ...args)

interface Run {
  /** what it listens on; undefined when it exited instead */
  url?: string
  pid: number
  code: number | null
  log: string
  end(sig?: NodeJS.Signals): Promise<unknown>
}

/** `tdsrv start`, until it listens or gives up. */
async function start(...args: string[]): Promise<Run> {
  const p = Bun.spawn([...CMD, 'start', '--config', cfg(), ...args], { env, stdout: 'pipe', stderr: 'pipe', stdin: 'ignore' })
  const run: Run = { pid: p.pid, code: null, log: '', end: (sig = 'SIGTERM') => (p.kill(sig), p.exited) }
  running.push(run)
  const read = async (s: ReadableStream<Uint8Array>) => {
    const d = new TextDecoder()
    for await (const c of s) run.log += d.decode(c, { stream: true })
  }
  const drained = Promise.all([read(p.stdout), read(p.stderr)])
  void p.exited.then(() => drained).then(() => (run.code = p.exitCode ?? 128))
  await waitFor(() => run.code !== null || /Pair a device/.test(run.log), 15_000, 'the server to start or stop')
  run.url = run.code === null ? /listening\s+(\S+)/.exec(run.log)?.[1] : undefined
  return run
}

/** Pairs an owner's device in one step, with the link `tdsrv pair` gives. */
async function owner(...which: string[]) {
  const link = JSON.parse((await ok('pair', '--json', '--permissions', 'all', ...which)).out) as { url: string; code: string }
  const signer = await makeSigner()
  const client = newClient(link.url, signer)
  clients.push(client)
  const { id } = await client.pair(link.code, 'Owner')
  return { client, id, signer, url: link.url }
}
type Owner = Awaited<ReturnType<typeof owner>>

async function again(o: Owner, url: string) {
  const client = newClient(url, o.signer, o.id)
  clients.push(client)
  client.connect()
  await waitFor(() => ['ready', 'failed'].includes(client.state), 10_000, 'an answer')
  if (client.state === 'failed') throw new Error(client.error)
  return client
}

/** Everything a simulator run could loosen, as the server says and as it is stored. */
const settings = async (c: TastyDeskClient) => {
  const { settings: s } = await c.call('agent.status')
  return { approval: s.requireApproval, accounts: s.accounts, place: s.permissions['orders:place'], token: (await c.call('agent.token')).token, devices: (await c.call('devices.list')).map((d) => d.id) }
}
const readOnly = async (c: TastyDeskClient) => (await c.call('status')).readOnly

/** The live server as its owner left it: approval needed, one account, read-only. */
async function liveSetUp() {
  const o = await owner()
  await o.client.call('agent.update', { patch: { enabled: true, requireApproval: true, accounts: ['LIVE1'] } })
  await o.client.call('server.setReadOnly', { readOnly: true })
  return { o, before: await settings(o.client) }
}
/** What someone trying the simulator does. */
async function loosenSimulator() {
  const o = await owner(SIM)
  await o.client.call('agent.update', { patch: { enabled: true, requireApproval: false, accounts: ['5WT00001'], permissions: { 'orders:place': true } as never } })
  await o.client.call('agent.regenerateToken')
  await o.client.call('server.setReadOnly', { readOnly: true })
  await o.client.call('server.setReadOnly', { readOnly: false })
  return o
}

/** An order sent live and long done, as the live server's store has them. */
function sentLive(s: Store) {
  const at = Date.now() - 86400_000
  new IntentStore(s.db).insert({
    id: 'sent-live', env: 'production', account: 'LIVE1', operation: 'cancel', principal: { kind: 'device', id: 'd' }, clientRequestId: 'old', targetOrderId: '4000',
    view: { summary: [], warnings: [] }, context: { components: ['4000'], done: [] }, brokerageGen: 1, review: 'reviewed', dispatch: 'acknowledged', createdAt: at, expiresAt: at, updatedAt: at, checks: 0
  })
}

/** The data folder as an earlier version left it, whether it ran live or the simulator: all in the folder itself, all allowed. */
async function oldFolder(dir = data()) {
  const s = new Store(dir)
  const signer = await makeSigner()
  const d = s.addDevice({ name: 'Phone', publicKey: signer.publicKey, permissions: ['read', 'preview', 'trade', 'modify', 'admin'] })
  s.addPairingCode('AAAAABBBBB', ['read', 'trade', 'admin'], 600_000)
  s.setKv('agent', { enabled: true, requireApproval: false, accounts: ['5WT00001'], permissions: { 'orders:place': true } })
  s.setSecret('mcp_token', 'old')
  s.close()
  return { signer, id: d.id }
}
const allowed = (dir = data()) => {
  const s = new Store(dir)
  const r = { devices: s.devices().length, codes: s.activePairingCodes(), agent: s.getKv('agent'), token: s.getSecret('mcp_token') }
  s.close()
  return r
}
const NOTHING = { devices: 0, codes: 0, agent: undefined, token: undefined }
const editEnv = (e: string) => {
  const p = join(cfg(), 'config.json')
  writeFileSync(p, JSON.stringify({ ...JSON.parse(readFileSync(p, 'utf8')), env: e }))
}
/** The server that runs here, as one of an earlier version: it holds no lock, and its runtime file doesn't say it does. */
function asEarlierVersion() {
  rmSync(data(LOCK_FILE))
  const { locks: _, ...rt } = JSON.parse(readFileSync(data(RUNTIME_FILE), 'utf8'))
  writeFileSync(data(RUNTIME_FILE), JSON.stringify(rt))
}

describe('read-only upgrades', () => {
  it('keeps the config lock across init --force until explicitly cleared', async () => {
    const locked = () => JSON.parse(readFileSync(join(cfg(), 'config.json'), 'utf8')).readOnly
    await init('simulator', '--read-only')
    const kept = await init('simulator', '--force')
    expect(locked()).toBe(true)
    expect(kept.out).toMatch(/readOnly +on/)
    expect((await tdsrv('init', '--force', '--read-only', '--no-read-only')).code).toBe(2)
    expect(locked()).toBe(true)
    expect((await init('simulator', '--force', '--no-read-only')).out).toMatch(/readOnly +off/)
    expect(locked()).toBe(false)
    expect((await init('simulator', '--force')).out).toMatch(/readOnly +off/)
  })

  it('installs a locked service even with an unlocked config', async () => {
    await init('simulator')
    const plan = (await ok('service', 'install', '--dry-run')).out
    expect(plan).toContain('read-only (locked)')
    expect(plan).toContain('--read-only')
  })

  it('reports an unknown switch until the listener answers, then shows the effective mode', async () => {
    await init('simulator', '--public-url', 'https://desk.invalid')
    const status = async () => JSON.parse((await ok('status', '--json')).out).readOnly
    expect(await status()).toStartWith('unknown')
    const first = await start()
    expect(await status()).toStartWith('off')
    const runtime = data('simulator', RUNTIME_FILE)
    const info = JSON.parse(readFileSync(runtime, 'utf8'))
    writeFileSync(runtime, JSON.stringify({ ...info, listenUrl: 'http://127.0.0.1:0' }))
    expect(await status()).toStartWith('unknown')
    await first.end()
    await start('--read-only')
    expect(await status()).toStartWith('on (locked)')
  })

  it('waits for the new server after the service manager returns and fails if it never answers', async () => {
    await init('simulator')
    const first = await start()
    // Stand in for the service manager. Only the test controls when the server comes up.
    const marker = join(root, 'restarted')
    const manager = join(root, process.platform === 'darwin' ? 'launchctl' : 'systemctl')
    writeFileSync(manager, '#!/bin/sh\n: > "$MARKER"\n', { mode: 0o700 })
    writeFileSync(join(cfg(), 'service.json'), JSON.stringify({ files: [], scope: 'user' }))
    const restart = () => Bun.spawn([...CMD, '--config', cfg(), 'service', 'restart'], {
      env: { ...env, PATH: root, MARKER: marker }, stdout: 'pipe', stderr: 'pipe'
    })
    const p = restart()
    await waitFor(() => existsSync(marker), 5000, 'restart command')
    await first.end()
    const next = await start('--read-only')
    expect(await p.exited).toBe(0)
    expect(await new Response(p.stdout).text()).toContain(`running (pid ${next.pid})`)
    const stuck = restart()
    expect(await stuck.exited).toBe(1)
    expect(await new Response(stuck.stderr).text()).toContain('service logs')
  }, 15_000)
})

describe('simulator data and live data never share a store', () => {
  it('simulator then live: nothing done in the simulator is there on the next live start', async () => {
    await init()
    let live = await start()
    const { o, before } = await liveSetUp()
    o.client.close()
    await live.end()

    const sim = await start(SIM)
    expect(sim.log).toContain('SIMULATOR')
    const s = await loosenSimulator()
    await sim.end()

    live = await start()
    expect(live.log).toContain('LIVE (read-only)')
    const c = await again(o, live.url!)
    expect(await settings(c)).toEqual(before)
    expect(await readOnly(c)).toBe(true)
    await expect(again(s, live.url!)).rejects.toThrow(/Unknown device/)
  }, 60_000)

  it('live then simulator: the simulator starts with its own defaults and knows no live device', async () => {
    await init()
    const live = await start()
    const { o, before } = await liveSetUp()
    o.client.close()
    await live.end()

    const sim = await start(SIM)
    await expect(again(o, sim.url!)).rejects.toThrow(/Unknown device/)
    const s = await owner(SIM)
    expect(await readOnly(s.client)).toBe(false)
    expect((await s.client.call('agent.status')).settings).toMatchObject({ enabled: false, requireApproval: true, accounts: [] })
    await s.client.call('agent.update', { patch: { enabled: true } })
    const mine = await settings(s.client)
    expect(mine.devices).toEqual([s.id])
    expect(mine.token).not.toBe(before.token)
  }, 60_000)

  it('both at once on different ports: each keeps its own, and clients can tell the two apart', async () => {
    await init()
    const [live, sim] = await Promise.all([start(), start(SIM)])
    expect([live.code, sim.code]).toEqual([null, null])
    const { o, before } = await liveSetUp()
    const s = await loosenSimulator()
    expect([o.url, s.url]).toEqual([live.url!, sim.url!])
    expect(await settings(o.client)).toEqual(before)
    // what it reports is what its guard does
    expect(await readOnly(o.client)).toBe(true)
    await expect(o.client.call('orders.prepareCancel', { accountNumber: 'LIVE1', orderId: '1', clientRequestId: 'x' })).rejects.toThrow(/read-only/i)
    expect(await readOnly(s.client)).toBe(false)
    // an app keeps what it shows and caches per server id
    expect(s.client.server!.id).not.toBe(o.client.server!.id)
  }, 60_000)

  it("an earlier version's folder, the first time it is used for live: what was allowed in it is removed, the rest stays, and the app is told to pair again", async () => {
    await init()
    const phone = await oldFolder()
    const old = new Store(data())
    sentLive(old)
    old.setKv('watchlists', { lists: [], rev: 7 })
    old.setKv('drawings:AAPL', { symbol: 'AAPL', drawings: [], rev: 3 })
    old.setKv('readOnly', true)
    old.db.exec("DELETE FROM meta WHERE key = 'world'")
    old.close()
    // The simulator beside it changes nothing there.
    const sim = await start(SIM)
    expect(JSON.parse((await ok('devices', 'list', '--json', SIM)).out)).toEqual([])
    await sim.end()
    expect(allowed().devices).toBe(1)

    const live = await start()
    expect(live.log).toContain('LIVE (read-only)')
    expect(live.log).toMatch(/can't tell which devices and agents were allowed only in the simulator/)
    expect(live.log).toContain(`Pair each device again: tdsrv pair --config ${JSON.stringify(cfg())}`)
    expect(allowed()).toEqual(NOTHING)
    const s = new Store(data())
    expect(new IntentStore(s.db).get('sent-live')?.dispatch).toBe('acknowledged')
    expect([s.getKv<{ rev: number }>('watchlists')?.rev, s.getKv<{ rev: number }>('drawings:AAPL')?.rev]).toEqual([7, 3])
    s.close()

    // The app shows this; one `tdsrv pair` and it is back, with the key it had.
    await expect(again({ ...phone } as unknown as Owner, live.url!)).rejects.toThrow(REMOVED_BY_UPGRADE)
    const link = JSON.parse((await ok('pair', '--json')).out) as { code: string }
    const client = newClient(live.url!, phone.signer)
    clients.push(client)
    const d = await client.pair(link.code, 'Phone')
    client.close()
    await live.end()

    // Only that once, also when the config goes to the simulator and back.
    await ok('init', '--env', 'simulator', '--port', '0', '--yes', '--force')
    expect((await ok('init', '--env', 'production', '--port', '0', '--yes', '--force')).err).toBe('')
    const next = await start()
    expect(next.log).not.toContain('Pair each device again')
    expect(JSON.parse((await ok('devices', 'list', '--json')).out)).toMatchObject([{ id: d.id }])
  }, 60_000)

  it('a server configured as the simulator uses the same folder as --simulator, never the live one', async () => {
    await init('simulator')
    expect(readdirSync(data())).toEqual(['simulator'])
    const sim = await start()
    const o = await owner()
    expect((await start(SIM)).log).toContain(`pid ${sim.pid}`)
    o.client.close()
    await sim.end()
    // Set up again for live: the simulator's devices do not come along, and it keeps its own.
    await ok('init', '--env', 'production', '--port', '0', '--yes', '--force')
    expect(JSON.parse((await ok('devices', 'list', '--json')).out)).toEqual([])
    expect(JSON.parse((await ok('devices', 'list', '--json', SIM)).out)).toMatchObject([{ id: o.id }])
    expect(readdirSync(data('simulator'))).not.toContain('simulator')
  }, 60_000)

  for (const [how, goLive] of [
    ['init --force', () => ok('init', '--env', 'production', '--port', '0', '--yes', '--force')],
    ['an edited config', async () => (editEnv('production'), await ok('devices', 'list'))],
    ['a login stored by the earlier version, then an edited config', async () => {
      const s = new Store(data())
      s.setSecret('tastytrade_credentials:production', 'not a real one')
      s.close()
      editEnv('production')
      return ok('devices', 'list')
    }],
    ['a run of this version, then an edited config', async () => {
      await (await start()).end()
      editEnv('production')
      return ok('devices', 'list')
    }],
    ['login', () => {
      const f = join(root, 'secret')
      writeFileSync(f, 'not a real one')
      return ok('login', '--env', 'production', '--no-verify', '--secret-file', f, '--refresh-file', f)
    }]
  ] as [string, () => Promise<{ err: string }>][])
    it(`an earlier version's simulator turned live by ${how}: nothing it allowed counts`, async () => {
      await init('simulator')
      await oldFolder()
      const s = new Store(data())
      sentLive(s)
      s.close()
      expect((await goLive()).err).toContain('Pair each device again: tdsrv pair')
      expect(allowed()).toEqual(NOTHING)
    }, 60_000)

  it("the live server refuses a simulator's folder and the simulator a live server's, running or not", async () => {
    await init()
    const sim = await start(SIM)
    const s = await owner(SIM)
    const live = ['init', '--env', 'production', '--port', '0', '--yes', '--force', '--data', data('simulator')]
    expect((await tdsrv(...live)).err).toContain("is a simulator's data folder")
    s.client.close()
    await sim.end()
    expect((await tdsrv(...live)).err).toContain("is a simulator's data folder")
    expect(JSON.parse(readFileSync(join(cfg(), 'config.json'), 'utf8')).dataDir).toBe(data())
    expect(JSON.parse((await ok('devices', 'list', '--json', SIM)).out)).toMatchObject([{ id: s.id }])

    const folder = join(root, 'other', 'simulator')
    await ok('init', '--env', 'production', '--port', '0', '--yes', '--force', '--data', folder)
    expect((await tdsrv('init', '--env', 'simulator', '--port', '0', '--yes', '--force', '--data', join(root, 'other'))).err).toContain("is a live server's data folder")
  }, 60_000)

  // Every store either server can find in `data/simulator`: a live server's own folder may be there too.
  for (const world of ['live', 'simulator'] as const)
    for (const [store, mark, runs] of [
      ['a new store', null, true],
      ["an earlier version's store", undefined, world === 'live'],
      ["a live server's store", 'live', world === 'live'],
      ["a simulator's store", 'simulator', world === 'simulator']
    ] as const)
      it(`${world} on ${store}: ${runs ? 'starts' : 'refused, and nothing in it changes'}`, async () => {
        const dir = data('simulator')
        const all = () => {
          const db = new Database(join(dir, DB_FILE), { readonly: true })
          const tables = db.query('SELECT name, sql FROM sqlite_master ORDER BY name').all() as { name: string; sql: string | null }[]
          const r = tables.map((t) => [t, /^CREATE TABLE/.test(t.sql ?? '') ? db.query(`SELECT * FROM "${t.name}"`).all() : null])
          db.close()
          return r
        }
        await init()
        const goLive = () => {
          const p = join(cfg(), 'config.json')
          writeFileSync(p, JSON.stringify({ ...JSON.parse(readFileSync(p, 'utf8')), dataDir: dir }))
        }
        if (mark !== null) {
          await oldFolder(dir)
          const s = new Store(dir)
          s.setKv('readOnly', true)
          if (mark) s.setMeta('world', mark)
          else s.db.exec("DELETE FROM meta WHERE key = 'world'; ALTER TABLE intents DROP COLUMN working_ids; CREATE TABLE candles (symbol TEXT)")
          s.close()
        }
        const before = mark === null ? null : all()
        if (world === 'live') goLive()
        const run = await start(...(world === 'live' ? [] : [SIM]))
        if (runs) {
          expect(run.url).toBeDefined()
          await run.end()
          expect(allowed(dir).devices).toBe(mark ? 1 : 0)
          return
        }
        expect(run.code).toBe(1)
        expect(run.log).toContain(dir)
        expect(all()).toEqual(before!)
        if (mark || world === 'live') return
        // The earlier live server's owner upgrades it as if the simulator had never been tried.
        expect((await tdsrv('pair', SIM)).code).toBe(1)
        expect((await tdsrv('init', '--env', 'simulator', '--port', '0', '--yes', '--force')).err).toContain(dir)
        expect(all()).toEqual(before!)
        goLive()
        const live = await start()
        expect(live.log).toContain('LIVE (read-only)')
        expect(live.log).toContain('Pair each device again')
        expect(allowed(dir)).toEqual(NOTHING)
      }, 60_000)

  it("with a public URL for live, pairing with the simulator beside it is one step, at its own address", async () => {
    await init('production', '--public-url', 'https://desk.example.com')
    const [live, sim] = await Promise.all([start(), start(SIM)])
    expect(live.url).toBe('https://desk.example.com')
    expect(sim.url).toStartWith('http://127.0.0.1:')
    expect((await owner(SIM)).url).toBe(sim.url!)
    expect(JSON.parse((await ok('pair', '--json')).out).url).toBe('https://desk.example.com')
  }, 60_000)

  it('the CLI says which server it used, and points at the simulator when only that runs', async () => {
    await init()
    const sim = await start(SIM)
    expect(sim.log).toContain('tdsrv pair --simulator')
    for (const cmd of [['pair', '--no-qr'], ['devices', 'list'], ['status'], ['doctor', '--offline']]) {
      const live = await tdsrv(...cmd)
      expect(live.all).toContain(data())
      expect(live.all).not.toContain(data('simulator'))
      expect((await tdsrv(...cmd, SIM)).all).toContain(data('simulator'))
    }
    expect((await ok('pair', '--no-qr')).out).toContain('tdsrv pair --simulator')
    expect(JSON.parse((await ok('status', '--json')).out)).toMatchObject({ server: 'not running', env: expect.stringContaining('production'), also: expect.stringContaining(sim.url!) })
    expect(JSON.parse((await ok('status', '--json', SIM)).out)).toMatchObject({ server: `running (pid ${sim.pid})`, env: 'simulator (configured: production)', data: data('simulator') })
    const plan = (await ok('service', 'install', '--dry-run', '--', SIM)).out
    expect(plan).toContain('Mode    simulator')
    expect(plan).toContain(`Data    ${data('simulator')}`)
    expect((await ok('service', 'install', '--dry-run')).out).toContain(`Data    ${data()}\n`)
  }, 60_000)
})

describe('whoever may trade can also cancel', () => {
  const permissions = async (id: string) => JSON.parse((await ok('devices', 'list', '--json', SIM)).out).find((d: { id: string }) => d.id === id).permissions

  it('a device given `trade` alone cancels the order it sent, and the command says what it gave', async () => {
    await init()
    await start(SIM)
    const link = JSON.parse((await ok('pair', '--json', SIM)).out) as { url: string; code: string }
    const signer = await makeSigner()
    const client = newClient(link.url, signer)
    clients.push(client)
    const { id } = await client.pair(link.code, 'Phone')
    expect(await permissions(id)).toEqual(['read', 'preview'])

    const said = (await ok('devices', 'grant', id, 'trade', SIM)).out
    expect(said).toContain('Phone can now place, change and cancel orders')
    expect(said).toContain('now has: read, preview, trade, modify')
    await waitFor(async () => (await client.call('status')).api === 'connected', 10_000, 'the simulator')
    const accountNumber = '5WT00001'
    const review = await client.call('orders.preview', { accountNumber, clientRequestId: 'buy', order: limitBuy() } as never)
    const sent = await client.call('orders.submit', { intentId: review.id, accountNumber })
    expect(sent.outcome).toBe('accepted')
    const cancel = await client.call('orders.prepareCancel', { accountNumber, orderId: sent.broker!.orderId!, clientRequestId: 'cancel' })
    expect((await client.call('orders.submit', { intentId: cancel.id, accountNumber })).outcome).toBe('accepted')
  }, 60_000)

  it('the command says what the device can do, not what it was given, and what it still needs', async () => {
    await init()
    await start(SIM)
    const { id } = await owner(SIM)
    const preview = `it also needs preview: tdsrv devices grant ${id} preview --simulator`
    await ok('devices', 'grant', id, '--replace', 'read', SIM)
    const trade = (await ok('devices', 'grant', id, 'trade', SIM)).out
    expect(trade).toContain('can now cancel orders.')
    expect(trade).toContain(`To place and change them ${preview}`)
    expect(await permissions(id)).toEqual(['read', 'trade', 'modify'])
    await ok('devices', 'deny', id, 'trade', SIM)
    expect((await ok('devices', 'grant', id, 'modify', SIM)).out).toContain(`can now cancel orders. To change them ${preview}`)
    await ok('devices', 'grant', id, 'preview', SIM)
    const all = (await ok('devices', 'grant', id, 'trade', SIM)).out
    expect(all).toContain('can now place, change and cancel orders.')
    expect(all).not.toContain('also needs')
  }, 60_000)

  it('no other permission brings one, and what was given is taken away one by one', async () => {
    await init()
    await start(SIM)
    const { id } = await owner(SIM)
    const after = async (...args: string[]) => {
      await ok('devices', args[0]!, id, ...args.slice(1), SIM)
      return permissions(id)
    }
    expect(await after('grant', '--replace', 'read', 'preview')).toEqual(['read', 'preview'])
    expect(await after('grant', 'admin')).toEqual(['read', 'preview', 'admin'])
    expect(await after('grant', 'trade')).toEqual(['read', 'preview', 'trade', 'modify', 'admin'])
    // without trade it can still cancel what is open
    expect(await after('deny', 'trade')).toEqual(['read', 'preview', 'modify', 'admin'])
    await after('grant', 'trade')
    expect(await after('deny', 'modify')).toEqual(['read', 'preview', 'trade', 'admin'])
    // it holds trade alone: a grant of something else does not widen that
    expect(await after('grant', 'preview')).toEqual(['read', 'preview', 'trade', 'admin'])
    expect(JSON.parse((await ok('pair', '--json', '--permissions', 'read,preview,trade', SIM)).out).permissions).toEqual(['read', 'preview', 'trade', 'modify'])
  }, 60_000)
})

describe('one running server per data folder', () => {
  /** A cancel the running server sent and has no answer to yet. */
  const underWay = () => {
    const s = new Store(data())
    const now = Date.now()
    new IntentStore(s.db).insert({
      id: 'under-way', env: 'production', account: 'LIVE1', operation: 'cancel', principal: { kind: 'device', id: 'd' }, clientRequestId: 'one', targetOrderId: '5000',
      view: { summary: [], warnings: [] }, context: { components: ['5000'], done: [] }, brokerageGen: 1, review: 'reviewed', dispatch: 'dispatching', createdAt: now, expiresAt: now + 120_000, updatedAt: now, checks: 0
    })
    s.close()
  }
  const dispatch = () => {
    const s = new Store(data())
    const r = new IntentStore(s.db).get('under-way')!.dispatch
    s.close()
    return r
  }

  it('a second start gives up, names the running server and leaves its cancel under way alone; kill -9 and start recovers it', async () => {
    await init()
    const first = await start()
    underWay()
    const second = await start('--port', '0')
    expect(dispatch()).toBe('dispatching')
    expect(second.code).toBe(1)
    expect(second.log).toContain(`pid ${first.pid}`)
    expect(second.log).toContain(first.url!)
    // the one that gave up took nothing with it
    expect(JSON.parse(readFileSync(data(RUNTIME_FILE), 'utf8')).pid).toBe(first.pid)
    // the CLI reads and writes while it runs
    const o = await owner()
    await ok('devices', 'grant', o.id, 'read')
    expect((await ok('status')).out).toContain(`running (pid ${first.pid})`)
    o.client.close()

    await first.end('SIGKILL')
    expect((await ok('status')).out).toContain('not running')
    expect(dispatch()).toBe('dispatching')
    const next = await start()
    expect(next.code).toBeNull()
    expect(dispatch()).toBe('unknown')
    await again(o, next.url!)
  }, 60_000)

  it("a running server of an earlier version, which holds no lock, is not started over, on another port or its own", async () => {
    await init()
    const old = await start()
    asEarlierVersion()
    underWay()
    const file = readFileSync(data(RUNTIME_FILE), 'utf8')
    for (const port of ['0', new URL(old.url!).port]) {
      const next = await start('--port', port)
      expect([next.code, next.log]).toEqual([1, expect.stringContaining(`already running on ${data()} (pid ${old.pid}, ${old.url}`)])
      expect(dispatch()).toBe('dispatching')
      expect(readFileSync(data(RUNTIME_FILE), 'utf8')).toBe(file)
    }
    // Crashed, it is recovered from, also when its pid is another program's by now.
    await old.end('SIGKILL')
    const other = Bun.spawn(['sleep', '60'])
    writeFileSync(data(RUNTIME_FILE), JSON.stringify({ ...JSON.parse(file), pid: other.pid }))
    const next = await start()
    other.kill()
    expect(next.url).toBeDefined()
    expect(dispatch()).toBe('unknown')
  }, 60_000)

  it('while a server of an earlier version runs, its folder is not taken over for live, with devices in it or without', async () => {
    await init()
    const old = await start()
    asEarlierVersion()
    const unclaimed = () => {
      const s = new Store(data())
      s.db.exec("DELETE FROM meta WHERE key = 'world'")
      s.close()
    }
    unclaimed()
    editEnv('simulator')
    const goLive = ['init', '--env', 'production', '--port', '0', '--yes', '--force']
    const refused = [1, expect.stringContaining(`already running on ${data()} (pid ${old.pid}`)]
    const empty = await tdsrv(...goLive)
    expect([empty.code, empty.err]).toEqual(refused)
    expect(JSON.parse(readFileSync(join(cfg(), 'config.json'), 'utf8')).env).toBe('simulator')
    editEnv('production')
    const pair = await tdsrv('pair', '--json')
    expect([pair.code, pair.err, pair.out]).toEqual([...refused, ''])
    await oldFolder()
    const r = await tdsrv(...goLive)
    expect([r.code, r.err]).toEqual(refused)
    expect(allowed().devices).toBe(1)
    await old.end('SIGKILL')
    await ok(...goLive)
    expect(allowed()).toEqual(NOTHING)
  }, 60_000)

  for (const which of [[], [SIM]])
    it(`of several ${which.length ? 'simulators' : 'servers'} started at once, one runs; after it stops another can`, async () => {
      await init()
      const all = await Promise.all([1, 2, 3].map(() => start(...which)))
      const up = all.filter((r) => r.url)
      expect(up).toHaveLength(1)
      for (const r of all) if (!r.url) expect([r.code, r.log]).toEqual([1, expect.stringContaining('already')])
      await up[0].end()
      expect((await start(...which)).url).toBeDefined()
    }, 60_000)

  it('waits for another process that is setting up the new database, and does not say it is locked', async () => {
    const other = Bun.spawn(
      [process.execPath, '-e', "const d = new (require('bun:sqlite').Database)(process.argv[1], { create: true }); d.exec('BEGIN IMMEDIATE'); console.log('held'); await Bun.sleep(300); d.close()", join(root, DB_FILE)],
      { env, stdout: 'pipe', stderr: 'inherit', stdin: 'ignore' }
    )
    const { value } = await other.stdout.getReader().read()
    expect(new TextDecoder().decode(value)).toContain('held')
    const s = new Store(root, 'simulator')
    expect(s.db.query('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' })
    s.close()
    expect(await other.exited).toBe(0)
  }, 20_000)

  it('a start that fails leaves the folder free', async () => {
    await init()
    const failed = await start('--host', '0.0.0.0')
    expect(failed.code).toBe(1)
    expect((await start()).url).toBeDefined()
  }, 60_000)
})

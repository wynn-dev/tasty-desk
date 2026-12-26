import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ServerUpdate } from '@tasty-desk/protocol'
import { Database } from 'bun:sqlite'
import { DB_FILE } from '../src/paths'
import { databaseCopy, placeProgram, SERVICE_DIR_ENV } from '../src/update/files'
import { VERSION } from '../src/version'
import { ASSET, fakeReleases, says } from './fakeReleases'
import { device, fixture, limitBuy, until } from './fakeBroker'
import { pairClient, startServer, waitFor, type Harness } from './helpers'

const me = device()

describe('an order whose answer was lost, and an update', () => {
  it('is named, and is after the update and after going back what it was before: unknown, searched for, never sent again, and holding back a second close', async () => {
    const f = fixture({ fastMs: 20, slowMs: 20, fastForMs: 5000 })
    try {
      f.broker.script = () => ({ kind: 'unknown', reason: 'timeout' })
      let scans = 0
      f.broker.scanScript = () => (scans++, { live: { orders: [], complete: false }, history: { orders: [], complete: false } })
      f.broker.store('A1').positions.set('AAPL', 1)
      const sell = { accountNumber: 'A1', closes: true, order: { ...limitBuy(), priceEffect: 'Credit' as const, legs: [{ instrumentType: 'Equity' as const, symbol: 'AAPL', quantity: 1, action: 'Sell to Close' as const }] } }
      const i = await f.engine.preview(me, sell)
      expect((await f.engine.submit(me, { intentId: i.id, accountNumber: 'A1' })).outcome).toBe('unknown')
      const HELD_BACK = /an order whose outcome is unknown .* may already close 1/
      await expect(f.engine.preview(me, sell)).rejects.toThrow(HELD_BACK)
      expect(f.engine.sending()).toBeNull()
      expect(f.engine.lost()).toEqual([{ id: i.id, name: expect.stringMatching(/^the order "Sell to Close 1 AAPL.*" from /) }])

      // The update: this server closes, and the next one starts on the same database.
      // Going back starts the old one on a copy of it, taken after the close.
      const copy = join(mkdtempSync(join(tmpdir(), 'td-copy-')), DB_FILE)
      expect(f.engine.close('Updating.')).toBeNull()
      f.engine.stop()
      f.store.db.exec(`VACUUM INTO '${copy}'`)
      const { Store } = await import('../src/db')
      const back = new Store(join(copy, '..'))
      for (const engine of [f.restart(), f.restart(back)]) {
        const before = scans
        await until(() => scans > before + 1, 3000, 'the search to go on')
        expect(engine.view(i.id)?.outcome).toBe('unknown')
        expect(engine.lost().map((l) => l.id)).toEqual([i.id])
        await expect(engine.preview(me, sell)).rejects.toThrow(HELD_BACK)
        // The same order again is the same one, not a second.
        expect((await engine.submit(me, { intentId: i.id, accountNumber: 'A1' })).outcome).toBe('unknown')
        engine.stop()
      }
      expect(f.broker.transmits).toHaveLength(1)
      back.close()
      rmSync(join(copy, '..'), { recursive: true })
    } finally {
      f.close()
    }
  })
})

describe('closing for an update', () => {
  it('is refused while an order is on its way, and changes nothing', async () => {
    const f = fixture()
    try {
      let answer = () => {}
      f.broker.script = (op, b) => new Promise((done) => (answer = () => done(b.accept(op))))
      const open = await f.engine.preview(me, { accountNumber: 'A1', order: limitBuy('MSFT') })
      const i = await f.engine.preview(me, { accountNumber: 'A1', order: limitBuy() })
      const sent = f.engine.submit(me, { intentId: i.id, accountNumber: 'A1' })
      await until(() => f.broker.transmits.length)
      expect(f.engine.close('Updating.')).toMatch(/^The order "Buy to Open 1 AAPL.*is being sent\.$/)
      answer()
      expect((await sent).outcome).toBe('accepted')
      f.broker.script = null
      expect((await f.engine.submit(me, { intentId: open.id, accountNumber: 'A1' })).outcome).toBe('accepted')
    } finally {
      f.close()
    }
  })

  it('ends every open review: it is not sent then, nor after the restart', async () => {
    const f = fixture()
    try {
      const i = await f.engine.preview(me, { accountNumber: 'A1', order: limitBuy() })
      // One that is past its checks and about to go out.
      let go = () => {}
      f.broker.prepare = () => new Promise((r) => (go = r))
      const almost = await f.engine.preview(me, { accountNumber: 'A1', order: limitBuy('MSFT') })
      const sending = f.engine.submit(me, { intentId: almost.id, accountNumber: 'A1' }).catch((e) => e)
      await Bun.sleep(30)
      expect(f.engine.close('Updating; nothing was sent.')).toBeNull()
      go()
      const r = await sending
      expect(r instanceof Error ? r.message : r.outcome).toMatch(/Updating; nothing was sent|expired/)
      await expect(f.engine.preview(me, { accountNumber: 'A1', order: limitBuy() })).rejects.toThrow('Updating; nothing was sent.')
      expect(f.published.filter((p) => p.outcome === 'expired').map((p) => p.id).sort()).toEqual([i.id, almost.id].sort())
      f.engine.stop()
      f.broker.prepare = async () => {}
      const next = f.restart()
      for (const id of [i.id, almost.id]) {
        expect(next.view(id)?.outcome).toBe('expired')
        await next.submit(me, { intentId: id, accountNumber: 'A1' }).catch(() => {})
      }
      expect(f.broker.transmits).toEqual([])
    } finally {
      f.close()
    }
  })
})

describe('the button', () => {
  let gh: ReturnType<typeof fakeReleases>
  let h: Harness
  let dir: string
  let replaced: string[]
  beforeEach(async () => {
    gh = fakeReleases()
    gh.releases = [{ version: '99.0.0' }]
    dir = mkdtempSync(join(tmpdir(), 'td-button-'))
    const program = join(dir, 'program')
    writeFileSync(program, says(VERSION), { mode: 0o755 })
    replaced = []
    const files = placeProgram(program, join(dir, 'bin'))
    h = await startServer({}, { update: { asset: ASSET, files, automatic: false, api: gh.api, key: gh.key, timing: { tick: 10 }, replace: (v) => replaced.push(`${v.from} ${v.to}`) } })
  })
  afterEach(async () => {
    await h.close()
    gh.stop()
    rmSync(dir, { recursive: true, force: true })
  })

  it('is for devices that may trade; the others may look', async () => {
    const { client } = await pairClient(h, ['read', 'preview'])
    expect(client.features).toContain('server.update')
    expect(await client.call('server.updateStatus')).toMatchObject({ version: VERSION, canUpdate: true, automatic: false })
    expect(await client.call('server.checkUpdate')).toMatchObject({ state: 'available', latest: '99.0.0' })
    await expect(client.call('server.update')).rejects.toThrow(/does not have the "trade" permission/)
    await Bun.sleep(50)
    expect(replaced).toEqual([])
    client.close()
  })

  it('updates once however often it is pressed, tells every app, and stops the server', async () => {
    const { client } = await pairClient(h, ['read', 'preview', 'trade'])
    const other = await pairClient(h, ['read', 'preview', 'trade'])
    const seen: ServerUpdate[] = []
    other.client.on('serverUpdate', (u: ServerUpdate) => void seen.push(u))
    await waitFor(() => h.server.session.status.api === 'connected', 10_000)
    const review = await client.preview({ accountNumber: '5WT00001', order: limitBuy() })
    const [a, b] = await Promise.all([client.call('server.update'), other.client.call('server.update')])
    expect([a.requested, b.requested]).toEqual([true, true])
    await waitFor(() => replaced.length)
    expect(replaced).toEqual([`${VERSION} 99.0.0`])
    expect(seen.at(-1)).toMatchObject({ state: 'installing', latest: '99.0.0' })
    expect(h.server.engine.intents.get(review.id)?.review).toBe('expired')
    expect(h.store.db.query("SELECT count(*) n FROM audit WHERE action = 'server.update'").get()).toEqual({ n: 3 })
    await expect(fetch(new URL('/healthz', h.url))).rejects.toThrow()
    client.close()
    other.client.close()
  })
})

it('goes on working when the database can not take the update down', async () => {
  const h = await startServer()
  const { client } = await pairClient(h, ['read', 'preview', 'trade'])
  await waitFor(() => h.server.session.status.api === 'connected', 10_000)
  const audit = h.store.audit.bind(h.store)
  h.store.audit = (r) => {
    if (r.action === 'server.update') throw new Error('disk I/O error')
    audit(r)
  }
  const order = { accountNumber: '5WT00001', order: limitBuy() }
  const open = await client.preview(order)
  expect(await (h.server as any).installUpdate({ from: '1.0.0', to: '2.0.0' })).toMatch(/can't write to its database: disk I\/O error/)
  expect((await client.submitIntent({ intentId: open.id, accountNumber: '5WT00001' })).outcome).toBe('accepted')
  expect((await client.preview(order)).outcome).toBe('reviewed')
  client.close()
  await h.close()
})

it('a server that cannot update itself says why', async () => {
  const h = await startServer()
  const { client } = await pairClient(h, ['read', 'preview', 'trade'])
  expect(await client.call('server.updateStatus')).toMatchObject({ canUpdate: false, cannot: expect.any(String), state: 'unknown' })
  await expect(client.call('server.update')).rejects.toThrow(/does not run as a service/)
  client.close()
  await h.close()
})

it('a new version on trial answers its health check and nobody else', async () => {
  const h = await startServer()
  await h.server.stop()
  const { DeskServer } = await import('../src/server')
  const { loadMasterKey } = await import('../src/secrets')
  const server = new DeskServer({ config: h.config, store: h.store, box: loadMasterKey(h.configDir).box, forceReadOnly: false, log: () => {} })
  await server.start({ trial: true })
  expect(await (await fetch(new URL('/healthz', server.listenUrl))).json()).toEqual({ ok: true, version: VERSION })
  for (const path of ['/', '/v1/ws', '/mcp']) expect((await fetch(new URL(path, server.listenUrl))).status).toBe(503)
  expect(existsSync(join(h.config.dataDir, 'server.json'))).toBe(false)
  // What fails while it begins to work still finds the trial open, and everybody else outside.
  expect(() => server.open(() => { throw new Error('not yet') })).toThrow('not yet')
  expect((await fetch(new URL('/', server.listenUrl))).status).toBe(503)
  server.open()
  expect((await fetch(new URL('/', server.listenUrl))).status).toBe(200)
  await server.stop()
  await h.close()
})

describe('`tdsrv start` on trial', () => {
  it('ends the trial when it works, and says what went wrong when it does not', async () => {
    const h = await startServer()
    const { client } = await pairClient(h)
    await waitFor(() => h.server.session.status.api === 'connected', 10_000)
    await client.preview({ accountNumber: '5WT00001', order: limitBuy() })
    client.close()
    await h.server.stop()
    h.store.close()
    const dataDir = join(h.configDir, 'data')
    const files = placeProgram(process.execPath, join(dataDir, 'bin'))
    const db = join(h.config.dataDir, DB_FILE)
    const start = (env: Record<string, string | undefined> = {}) => {
      writeFileSync(files.trial, `0.0.1\n${VERSION}\n${db}\n`)
      writeFileSync(databaseCopy(db), 'copy')
      return Bun.spawn([process.execPath, join(import.meta.dir, '../src/cli.ts'), 'start', '--config', h.configDir], { env: { PATH: process.env.PATH!, HOME: h.configDir, [SERVICE_DIR_ENV]: files.dir, ...env }, stdout: 'pipe', stderr: 'pipe' })
    }
    // The port is another program's.
    writeFileSync(join(h.configDir, 'config.json'), JSON.stringify({ ...JSON.parse(await Bun.file(join(h.configDir, 'config.json')).text()), listen: { host: '127.0.0.1', port: 1 } }))
    let p = start()
    expect(await p.exited).toBe(1)
    expect(existsSync(files.trial)).toBe(true)
    expect(existsSync(databaseCopy(db))).toBe(true)
    expect(await Bun.file(files.error).text()).not.toBe('')

    writeFileSync(join(h.configDir, 'config.json'), JSON.stringify({ ...JSON.parse(await Bun.file(join(h.configDir, 'config.json')).text()), listen: { host: '127.0.0.1', port: 0 } }))
    // Healthy at first, and fails when it begins to work: that must not end the trial either.
    const change = (sql: string) => {
      const d = new Database(db)
      d.exec(sql)
      d.close()
    }
    change("CREATE TRIGGER broken BEFORE DELETE ON intents BEGIN SELECT RAISE(ABORT, 'the orders do not load'); END")
    p = start()
    expect(await p.exited).toBe(1)
    expect([existsSync(files.trial), existsSync(databaseCopy(db))]).toEqual([true, true])
    expect(await Bun.file(files.error).text()).toContain('the orders do not load')
    change('DROP TRIGGER broken')

    // By hand, not as the service: what it writes could be undone.
    p = start({ [SERVICE_DIR_ENV]: undefined })
    expect(await p.exited).toBe(1)
    expect(await new Response(p.stderr).text()).toContain('An update of the server is being put in place')
    expect(existsSync(files.trial)).toBe(true)

    p = start()
    await waitFor(() => !existsSync(files.trial), 10_000)
    await waitFor(() => existsSync(join(h.config.dataDir, 'server.json')), 10_000)
    expect([existsSync(files.error), existsSync(databaseCopy(db))]).toEqual([false, false])
    p.kill()
    await p.exited
    const d = new Database(db, { readonly: true })
    expect(d.query("SELECT args FROM audit WHERE action = 'server.updated'").all()).toContainEqual({ args: `0.0.1 to ${VERSION}` })
    d.close()
    rmSync(join(h.configDir, '..'), { recursive: true, force: true })
  }, 40_000)
})

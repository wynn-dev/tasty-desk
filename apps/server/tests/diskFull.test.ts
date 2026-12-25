import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { closeSync, mkdirSync, mkdtempSync, openSync, readdirSync, rmSync, statSync, writeSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ServerAlarm } from '@tasty-desk/core/types'
import { CLOSE } from '@tasty-desk/protocol'
import { createPairingCode } from '../src/auth'
import { Store } from '../src/db'
import { DB_FILE, RESERVE_FILE } from '../src/paths'
import { DiskReserve, RESERVE_BYTES } from '../src/reserve'
import { device, fixture, limitBuy, rawOrder } from './fakeBroker'
import { cancelOrder, makeSigner, newClient, pairClient, startServer, waitFor, type Harness, type TestClient } from './helpers'

// On a really full disk: this file runs itself again with its temporary folder
// on a small one, ext4 where it may mount that (as on CI), else in memory.

const disk = process.env.TD_SMALL_DISK
const run = (...cmd: string[]) => {
  const r = Bun.spawnSync(cmd, { stderr: 'pipe' })
  return { ok: r.exitCode === 0, out: `${r.stdout}${r.stderr}` }
}

if (!disk)
  it.skipIf(process.platform !== 'linux')('on a small full disk', () => {
    const dir = mkdtempSync(join(tmpdir(), 'td-disk-'))
    const at = join(dir, 'disk')
    const test = ['env', `TD_SMALL_DISK=${at}`, `TMPDIR=${at}`, process.execPath, 'test', '--timeout', '30000', import.meta.path]
    mkdirSync(at)
    const root = ['sudo', '-n']
    const image = join(dir, 'image')
    const ext4 = run(...root, 'true').ok && run('truncate', '-s', '48M', image).ok && run('mkfs.ext4', '-q', '-m', '0', image).ok && run(...root, 'mount', '-o', 'loop', image, at).ok
    try {
      if (ext4) run(...root, 'chown', String(process.getuid!()), at)
      const r = ext4 ? run(...test) : run('unshare', '-rm', 'sh', '-c', 'mount -t tmpfs -o size=40m small "$0" && exec "$@"', at, ...test)
      console.log(`small disk: ${ext4 ? 'ext4' : 'tmpfs'}\n${r.out}`)
      expect(r.ok).toBe(true)
    } finally {
      if (ext4) run(...root, 'umount', at)
      rmSync(dir, { recursive: true, force: true })
    }
  }, 120_000)
else
  describe('small disk', () => {
    const A1 = '5WT00001'
    const junk = join(disk, 'junk')
    /** Take every byte that is free. */
    const fill = () => {
      const fd = openSync(junk, 'a')
      for (let size = 1 << 20; size; size >>= 1)
        try {
          for (;;) writeSync(fd, crypto.getRandomValues(new Uint8Array(Math.min(size, 65536))))
        } catch {
          /* no room for that much */
        }
      closeSync(fd)
    }
    const held = (dataDir: string) => statSync(join(dataDir, RESERVE_FILE)).size
    const id = () => crypto.randomUUID()

    let h: Harness | undefined
    let t: TestClient
    let alarms: ServerAlarm[]
    let poll: Timer | undefined
    const start = async () => {
      h = await startServer({ limits: { authPerMinute: 1000, orderActionsPerMinute: 1000, cancelsPerMinute: 1000 } as never })
      const { server } = h
      poll = setInterval(() => (server as any).checkDisk(), 100)
      await waitFor(() => h!.server.session.brokerage?.isReady && !h!.server.session.brokerage.accountUnavailable(A1))
      h.server.session.sim!.matching = false
      t = await pairClient(h, ['read', 'preview', 'trade', 'modify'])
      alarms = []
      t.client.on('alarm', (a) => alarms.push(a))
    }
    const place = async () => {
      const i = await t.client.preview({ accountNumber: A1, order: limitBuy() })
      return (await t.client.submitIntent({ accountNumber: A1, intentId: i.id })).broker!.orderId!
    }
    const cancel = (orderId: string) => cancelOrder(t.client, { accountNumber: A1, orderId, clientRequestId: id() })
    const sent = () => h!.server.session.sim!.mutations.map((m) => m.method)

    beforeEach(() => rmSync(junk, { force: true }))
    afterEach(async () => {
      clearInterval(poll)
      rmSync(junk, { force: true })
      t?.client.close()
      await h?.close()
      h = undefined
    })

    it('a cancel is saved and sent, orders and changes are refused in words, until there is room again', async () => {
      await start()
      const orderId = await place()
      const reviewed = await t.client.preview({ accountNumber: A1, order: limitBuy() })
      fill()
      const refused = { message: "The server's disk is full: nothing was sent, since every order is saved there first. Free some space on the server and try again. Cancels still work." }
      await expect(t.client.submitIntent({ accountNumber: A1, intentId: reviewed.id })).rejects.toMatchObject(refused)
      expect((await cancel(orderId)).outcome).toBe('accepted')
      const kept = held(h!.config.dataDir)
      expect(kept).toBeLessThan(RESERVE_BYTES)
      // What the cancel left of it is not for these, though there is room by now.
      await expect(t.client.submitIntent({ accountNumber: A1, intentId: reviewed.id })).rejects.toMatchObject(refused)
      await expect(t.client.preview({ accountNumber: A1, order: limitBuy() })).rejects.toMatchObject(refused)
      await expect(t.client.preview({ accountNumber: A1, operation: 'replace', orderId, changes: { orderType: 'Limit', timeInForce: 'Day', price: 2 } })).rejects.toMatchObject(refused)
      expect(sent()).toEqual(['POST', 'DELETE'])
      expect(h!.store.recentAudit('device', 10).find((e) => e.tool === 'orders.cancel')?.outcome).toBe('ok')

      rmSync(junk)
      await waitFor(() => held(h!.config.dataDir) === RESERVE_BYTES)
      expect((await t.client.submitIntent({ accountNumber: A1, intentId: reviewed.id })).outcome).toBe('accepted')
    })

    it('orders are refused on a full disk also when the database file still has room inside', async () => {
      await start()
      const reviewed = await t.client.preview({ accountNumber: A1, order: limitBuy() })
      // Past SQLite's checkpoint, so that it writes over its side file from the start again.
      for (let i = 0; i < 1100; i++) h!.store.setKv('x', i)
      fill()
      await expect(t.client.submitIntent({ accountNumber: A1, intentId: reviewed.id })).rejects.toThrow("The server's disk is full")
      await expect(t.client.preview({ accountNumber: A1, order: limitBuy() })).rejects.toThrow("The server's disk is full")
      expect(sent()).toEqual([])
    })

    it('a device can sign in on a full disk and cancel, also a phone that is first marked as needing a trade key', async () => {
      await start()
      const orderId = await place()
      const phone = await pairClient(h!, ['read'], 'ios')
      h!.store.db.exec('UPDATE devices SET needs_trade_key = 0')
      for (const x of [t, phone]) x.client.close()
      fill()
      for (const [x, platform] of [[t, undefined], [phone, 'ios']] as const) {
        const again = newClient(h!.url, x.signer, x.deviceId, platform)
        try {
          again.connect()
          await waitFor(() => again.state === 'ready')
          if (x === t) expect((await cancelOrder(again, { accountNumber: A1, orderId, clientRequestId: id() })).outcome).toBe('accepted')
        } finally {
          again.close()
        }
      }
      expect(h!.store.device(phone.deviceId)!.needsTradeKey).toBe(true)
      expect(sent()).toEqual(['POST', 'DELETE'])
    })

    const fullPairing = "The server's disk is full. Free some space, then try again with a new pairing code."

    /** Try to sign in or pair; the code the server closed that connection with, and what it said. */
    const refused = async (client: TestClient['client'], code?: string) => {
      let closed: [code: number, reason?: string] | undefined
      client.on('state', (s) => s.closeCode && (closed ??= [s.closeCode, s.error]))
      try {
        if (code) await client.pair(code, 'New device').catch(() => {})
        else client.connect()
        return await waitFor(() => closed)
      } finally {
        client.close()
      }
    }

    it('a sign-in or pairing refused on a full disk ends only its own connection: a device that is signed in still cancels', async () => {
      await start()
      const orderId = await place()
      const revoked = await pairClient(h!, ['read'])
      revoked.client.close()
      h!.store.revokeDevice(revoked.deviceId)
      const code = createPairingCode(h!.store, { ttlMs: 60_000, permissions: ['read'] })
      const devices = h!.store.devices().length
      fill()
      expect(await refused(newClient(h!.url, revoked.signer, revoked.deviceId))).toEqual([CLOSE.revoked, expect.any(String)])
      expect(await refused(newClient(h!.url, revoked.signer, t.deviceId))).toEqual([CLOSE.authFailed, expect.any(String)])
      expect(await refused(newClient(h!.url, await makeSigner()), code)).toEqual([CLOSE.internal, fullPairing])
      expect(h!.store.devices()).toHaveLength(devices)
      h!.config.limits.authPerMinute = 1
      expect(await refused(newClient(h!.url, revoked.signer, t.deviceId))).toEqual([CLOSE.rateLimited, expect.any(String)])
      expect(held(h!.config.dataDir)).toBe(RESERVE_BYTES)
      expect(t.client.state).toBe('ready')
      expect((await cancel(orderId)).outcome).toBe('accepted')
    })

    it('a new device is paired also when the disk fills up right after it was saved', async () => {
      await start()
      const orderId = await place()
      const add = h!.store.addDevice.bind(h!.store)
      h!.store.addDevice = (d) => {
        const device = add(d)
        fill()
        return device
      }
      const other = await pairClient(h!, ['read'])
      expect(other.client.state).toBe('ready')
      other.client.close()
      expect((await cancel(orderId)).outcome).toBe('accepted')
    })

    it('a phone that was saved, but not that it needs a trade key, is told to free space and pair with a new code', async () => {
      await start()
      const code = createPairingCode(h!.store, { ttlMs: 60_000, permissions: ['read', 'modify'] })
      clearInterval(poll)
      rmSync(join(h!.config.dataDir, RESERVE_FILE))
      const add = h!.store.addDevice.bind(h!.store)
      h!.store.addDevice = (d) => {
        const device = add(d)
        fill()
        return device
      }
      expect(await refused(newClient(h!.url, await makeSigner(), undefined, 'ios'), code)).toEqual([CLOSE.internal, fullPairing])
      expect(h!.store.activePairingCodes()).toBe(0)
      expect(t.client.state).toBe('ready')
    })

    it('a phone whose need of a trade key cannot be saved, with no space left for cancels either, is not let in, and the others stay', async () => {
      await start()
      const orderId = await place()
      const phone = await pairClient(h!, ['read', 'modify'], 'ios')
      phone.client.close()
      h!.store.db.exec('UPDATE devices SET needs_trade_key = 0')
      clearInterval(poll)
      rmSync(join(h!.config.dataDir, RESERVE_FILE))
      fill()
      const again = () => newClient(h!.url, phone.signer, phone.deviceId, 'ios')
      expect(await refused(again())).toEqual([CLOSE.internal, "The server's disk is full. Free some space, then try again."])
      expect([...(h!.server as any).conns.values()].map((c) => c.device?.id)).toEqual([t.deviceId])
      expect(t.client.state).toBe('ready')
      rmSync(junk)
      expect((await cancel(orderId)).outcome).toBe('accepted')
      const later = again()
      later.connect()
      await waitFor(() => later.state === 'ready')
      later.close()
      expect(h!.store.device(phone.deviceId)!.needsTradeKey).toBe(true)
    })

    it("an agent's cancel that the owner approves goes out on a full disk", async () => {
      await start()
      const orderId = await place()
      h!.server.agents.update({ enabled: true, requireApproval: true, accounts: [A1], allowedInstrumentTypes: ['Equity'], permissions: { 'orders:modify': true } } as never, (write) => write())
      const { token, url } = h!.server.agents.revealToken()
      t.client.on('approval', (a) => {
        fill()
        void t.client.call('approvals.respond', { id: a.id, approved: true })
      })
      fill()
      const res = await fetch(url, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'cancel_order', arguments: { accountNumber: A1, orderId, requestId: id() } } })
      })
      expect(await res.text()).toContain('accepted')
      expect(sent()).toEqual(['POST', 'DELETE'])
      expect(h!.store.recentAudit('device', 10).find((e) => e.tool === 'agent.approval')?.outcome).toBe('ok')
    })

    it('other commands leave the space for cancels alone, and the server can start with it', async () => {
      await start()
      const { configDir } = h!
      const { dataDir } = h!.config
      h!.store.claim('simulator', () => {})
      const tdsrv = (...args: string[]) => Bun.spawn([process.execPath, join(import.meta.dir, '../src/cli.ts'), ...args, '--config', configDir], { stdout: 'pipe', stderr: 'pipe', stdin: 'ignore' })
      fill()
      expect(await tdsrv('status', '--json').exited).toBe(0)
      const second = tdsrv('start')
      expect(await new Response(second.stderr).text()).toContain('A server is already running')
      expect(held(dataDir)).toBe(RESERVE_BYTES)

      t.client.close()
      await h!.server.stop()
      h!.store.close()
      fill()
      const server = tdsrv('start')
      try {
        let log = ''
        for await (const chunk of server.stdout) if ((log += new TextDecoder().decode(chunk)).includes('listening')) break
        expect(log).toContain('listening')
        expect(held(dataDir)).toBeLessThan(RESERVE_BYTES)
      } finally {
        server.kill('SIGKILL')
        await server.exited
      }
      h = undefined
    })

    it('every device hears once that the disk is almost full, also one that connects later', async () => {
      await start()
      await waitFor(() => alarms.length)
      const later = await pairClient(h!, ['read'])
      const heard: ServerAlarm[] = []
      later.client.on('alarm', (a) => heard.push(a))
      await waitFor(() => heard.length)
      await Bun.sleep(350)
      for (const list of [alarms, heard]) {
        expect(list).toHaveLength(1)
        expect(list[0]).toMatchObject({ level: 'warning', message: expect.stringMatching(/^The server's disk is almost full: \d+ MB left\. /) })
      }
      later.client.close()
    })

    it('another cancel after one whose outcome is unknown, on a full disk all the time', async () => {
      const f = fixture()
      const engine = f.restart(f.store)
      try {
        engine.reconciler.stop()
        f.store.reserve.fill()
        const raw = f.broker.hold('A1', rawOrder())
        f.broker.prepare = async () => fill()
        f.broker.script = () => (fill(), { kind: 'unknown', reason: 'HTTP 503' })
        const first = await engine.cancel(device(), { accountNumber: 'A1', orderId: String(raw.id), clientRequestId: id() })
        expect(first.outcome).toBe('unknown')
        f.broker.script = null
        fill()
        expect((await engine.recheck(first.id)).cancelAgain).toBeDefined()
        const next = await engine.prepareCancelAgain(device(), { accountNumber: 'A1', intentId: first.id, clientRequestId: id() })
        expect((await engine.submit(device(), { accountNumber: 'A1', intentId: next.id })).outcome).toBe('accepted')
        // Once the space for cancels is used up too, they say so.
        const last = String(f.broker.hold('A1', rawOrder()).id)
        rmSync(join(f.store.dataDir, RESERVE_FILE))
        fill()
        await expect(engine.cancel(device(), { accountNumber: 'A1', orderId: last, clientRequestId: id() })).rejects.toThrow(/disk is full, and so is the space it keeps for cancels: nothing was sent/)
        expect(f.broker.transmits).toHaveLength(2)
      } finally {
        rmSync(junk, { force: true })
        f.close()
      }
    })

    it('a recheck of two unknown cancels on a full disk counts for both', async () => {
      const f = fixture()
      const engine = f.restart(f.store)
      try {
        engine.reconciler.stop()
        f.store.reserve.fill()
        const orders = [0, 1].map(() => String(f.broker.hold('A1', rawOrder()).id))
        f.broker.script = () => ({ kind: 'unknown', reason: 'HTTP 503' })
        const unknown: string[] = []
        for (const orderId of orders) unknown.push((await engine.cancel(device(), { accountNumber: 'A1', orderId, clientRequestId: id() })).id)
        fill()
        for (const x of unknown) expect((await engine.recheck(x)).cancelAgain).toBeDefined()
      } finally {
        rmSync(junk, { force: true })
        f.close()
      }
    })

    // The simulator forgets its orders in a restart, so these use the fake broker.
    for (const crash of [false, true])
      it(`50 cancels and five restarts on a full disk, where something else takes every byte that comes free, after ${crash ? 'a crash, on SQLite\'s side files' : 'a clean stop, when SQLite has to make its side files again'}`, async () => {
        const f = fixture()
        const dir = f.store.dataDir
        f.store.reserve.fill()
        const orders = Array.from({ length: 50 }, () => String(f.broker.hold('A1', rawOrder()).id))
        f.engine.stop()
        if (crash) {
          // Another process has it open and dies, so nothing tidies up.
          const other = Bun.spawn([process.execPath, '-e', `const { Store } = await import(${JSON.stringify(join(import.meta.dir, '../src/db'))}); const s = new Store(${JSON.stringify(dir)}); s.setKv('x', 'y'); console.log('open'); setInterval(() => s, 1000)`], { stdout: 'pipe' })
          await other.stdout.getReader().read()
          f.store.close()
          other.kill('SIGKILL')
          await other.exited
        } else f.store.close()
        expect(readdirSync(dir).includes(`${DB_FILE}-wal`)).toBe(crash)
        fill()
        // It takes them after the review and after the send too.
        f.broker.prepare = async () => fill()
        f.broker.script = (op, b) => (fill(), b.accept(op))
        let store: Store | undefined
        try {
          for (let from = 0; from < orders.length; from += 10) {
            new DiskReserve(dir).makeRoomToOpen(() => {})
            store = new Store(dir)
            const engine = f.restart(store)
            for (const orderId of orders.slice(from, from + 10)) {
              fill()
              expect((await engine.cancel(device(), { accountNumber: 'A1', orderId, clientRequestId: id() })).outcome).toBe('accepted')
            }
            await expect(engine.preview(device(), { accountNumber: 'A1', order: limitBuy() })).rejects.toThrow('disk is full')
            engine.stop()
            store.close()
            fill()
          }
          console.log(`took ${(RESERVE_BYTES - held(dir)) / 1024} KB of ${RESERVE_BYTES / 1024} KB`)
          expect(f.broker.transmits.map((x) => x.kind)).toEqual(orders.map(() => 'cancel'))
        } finally {
          store?.close()
          f.close()
        }
      })
  })

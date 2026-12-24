import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { Order } from '@tasty-desk/core/types'
import { checkArgs, checkServiceInstallArgs, parseArgs } from '../src/cli'
import { Store } from '../src/db'
import { IntentStore } from '../src/orders/intents'
import { RUNTIME_FILE } from '../src/paths'
import { waitFor } from './helpers'

// The commands an owner types to switch trading on and off, as real processes.
// The live servers have no tastytrade login, so they never connect to it.

const CMD = process.env.TDSRV_BIN ? [resolve(process.env.TDSRV_BIN)] : [process.execPath, resolve(import.meta.dir, '../src/cli.ts')]
const env = { ...process.env, TDSRV_HOME: '', TASTY_FORCE_READONLY: '', TDSRV_MASTER_KEY: '', TDSRV_MASTER_KEY_FILE: '' }

let root: string
let running: { kill(sig?: NodeJS.Signals): void; exited: Promise<number> }[]
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'tdsrv-cli-'))
  running = []
})
afterEach(async () => {
  await Promise.all(running.map((p) => (p.kill('SIGKILL'), p.exited)))
  rmSync(root, { recursive: true, force: true })
})
const cfg = () => join(root, 'cfg')
const data = (...p: string[]) => join(root, 'data', ...p)

async function tdsrv(...args: string[]) {
  const p = Bun.spawn([...CMD, '--config', cfg(), ...args], { env, stdout: 'pipe', stderr: 'pipe', stdin: 'ignore' })
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
  return { code, out, err }
}
const init = async (...args: string[]) => {
  const r = await tdsrv('init', '--env', 'production', '--data', data(), '--yes', ...args)
  if (r.code) throw new Error(r.err)
  return r.out
}
/** `tdsrv start`, until it says how to pair or exits. */
async function start(...args: string[]) {
  const p = Bun.spawn([...CMD, 'start', '--config', cfg(), ...args], { env, stdout: 'pipe', stderr: 'pipe', stdin: 'ignore' })
  running.push(p)
  const run = { log: '', code: null as number | null, stop: async () => (p.kill('SIGTERM'), await done) }
  const read = async (s: ReadableStream<Uint8Array>) => {
    const d = new TextDecoder()
    for await (const c of s) run.log += d.decode(c, { stream: true })
  }
  const done = Promise.all([read(p.stdout), read(p.stderr), p.exited]).then(([, , code]) => (run.code = code))
  await waitFor(() => run.code !== null || /Pair a device/.test(run.log), 15_000, 'the server to start or stop')
  return run
}
const withStore = <T>(f: (s: Store) => T): T => {
  const s = new Store(data(), 'live')
  try {
    return f(s)
  } finally {
    s.close()
  }
}
/** An order as tastytrade last reported it, on the server's record. */
const reported = (id: string, status: string) =>
  withStore((s) =>
    new IntentStore(s.db).saveOrder('production', '5WT00001', {
      order: { id, accountNumber: '5WT00001', status, orderType: 'Limit', timeInForce: 'Day', underlying: 'F', legs: [{ symbol: 'F', action: 'Buy to Open', quantity: 1, instrumentType: 'Equity' }] } as unknown as Order
    })
  )

describe('a flag or word that a command does not take', () => {
  it.each(['--readonly', '--read_only', '-read-only', 'read-only', '--READ-ONLY', '--readOnly=true'])('`start %s` starts nothing and names it', async (typo) => {
    await init('--port', '0')
    const r = await tdsrv('start', typo)
    expect(r.code).toBe(2)
    expect(r.err).toContain(`"${typo.split('=')[0]}"`)
    expect(r.err).toContain('Did you mean --read-only?')
    expect(r.out).toBe('')
    expect(existsSync(data(RUNTIME_FILE))).toBe(false)
  })

  const refused = (...argv: string[]) => {
    try {
      checkArgs(parseArgs(argv))
      return ''
    } catch (e) {
      return (e as Error).message
    }
  }

  it.each(['init', 'login', 'logout', 'start', 'pair', 'devices list', 'devices revoke dev_1', 'devices trade-key-reset dev_1', 'status', 'doctor', 'service stop', 'service uninstall', 'update', 'version'])('`%s` refuses both', (command) => {
    const words = command.split(' ')
    expect(refused(...words, '--bogus')).toContain('"--bogus"')
    expect(refused(...words, 'stray')).toContain('"stray"')
    expect(refused(...words, '--', '--read-only')).toContain('"--read-only"')
    expect(refused(...words)).toBe('')
  })

  it('refuses them before a command changes anything', async () => {
    await init('--port', '0')
    const before = await tdsrv('status', '--json')
    for (const args of [['init', '--force', '--no-readonly'], ['logout', '--env', 'sandbox'], ['pair', '--permision', 'all'], ['devices', 'list', 'extra'], ['devices', 'remove', 'dev_1'], ['service', 'halt']]) {
      const r = await tdsrv(...args)
      expect([args, r.code, r.out]).toEqual([args, 2, ''])
    }
    expect((await tdsrv('init', '--force', '--no-readonly')).err).toContain('Did you mean --no-read-only?')
    expect((await tdsrv('status', '--json')).out).toBe(before.out)
  })

  it('`service install` names a misspelled start flag, before or after --', () => {
    const install = (...argv: string[]) => () => checkServiceInstallArgs(parseArgs(['service', 'install', ...argv]))
    expect(install('--readonly')).toThrow(/--readonly/)
    expect(install('--', '--readonly')).toThrow(/--readonly/)
    expect(install('--', 'read-only')).toThrow(/read-only/)
    expect(install('read-only')).toThrow(/read-only/)
  })

  // Every command line of the README, the tests and scripts of this repository, and the unit files that 0.2.0 to 0.2.2 wrote
  // (`start --config <dir>` and the start flags `service install` let through, which were the same in all three).
  it.each([
    'version',
    'init --env production --read-only',
    'init --env production --read-only --host 100.101.102.103 --allow-private-http',
    'init --env production --read-only --host 0.0.0.0 --tls-cert cert.pem --tls-key key.pem --public-url https://desk.example.com:7420',
    'init --env production --read-only --host 127.0.0.1 --port 7420 --trust-proxy --public-url https://desk.example.com',
    'init --force --env production --no-read-only --host 100.101.102.103 --allow-private-http',
    'init --env simulator --port 0 --name Desk --data /tmp/d --yes --force',
    'init --config /tmp/tdsrv',
    'login',
    'login --secret-file F --refresh-file F',
    'login --env sandbox --no-verify --secret-file F --refresh-file F',
    'login --simulator',
    'logout',
    'logout --simulator',
    'doctor',
    'doctor --offline --simulator',
    'doctor --config /etc/tdsrv',
    'start',
    'start --read-only',
    'start --simulator',
    'start --simulator --port 7421',
    'start --simulator --config /tmp/tdsrv',
    'start --config /etc/tdsrv --read-only',
    'start --config /etc/tdsrv --read-only --simulator --insecure --allow-private-http --host 0.0.0.0 --port 9000',
    'start --config=/etc/tdsrv --port=9000',
    '--config /tmp/tdsrv service restart',
    'service install -- --read-only',
    'service install --dry-run',
    'service install --dry-run -- --simulator',
    'service install --system --user-name tdsrv -- --read-only',
    'service uninstall --config /tmp/tdsrv',
    'service start',
    'service stop',
    'service restart',
    'service status',
    'service logs',
    'status',
    'status --json --simulator',
    'status --config /etc/tdsrv',
    'pair',
    'pair --simulator',
    'pair --config /etc/tdsrv',
    'pair --json --permissions all --simulator',
    'pair --permissions read,preview --ttl 5 --name Phone --url https://desk.example.com --no-qr',
    'devices',
    'devices list',
    'devices list --json --simulator',
    'devices grant dev_8f3a trade modify',
    'devices grant dev_8f3a all --replace',
    'devices deny dev_8f3a trade modify admin --yes --config /tmp/tdsrv',
    'devices revoke dev_8f3a',
    'devices revoke dev_8f3a --yes',
    'devices revoke dev_8f3a --regenerate-agent-token --simulator',
    'devices trade-key-reset dev_8f3a',
    'update'
  ])('takes `tdsrv %s`', (line) => {
    const a = parseArgs(line.split(' '))
    expect(() => checkArgs(a)).not.toThrow()
    if (a._[1] === 'install') expect(() => checkServiceInstallArgs(a)).not.toThrow()
  })
})

describe('init says what is so', () => {
  const login = async () => {
    writeFileSync(join(root, 'fake'), 'fake-credential-0000000000000000')
    expect((await tdsrv('login', '--no-verify', '--secret-file', join(root, 'fake'), '--refresh-file', join(root, 'fake'))).code).toBe(0)
  }
  const next = (out: string) => out.split('\n').filter((l) => /^(Next|Then): /.test(l))

  it('names the steps that are left: a login only when none is stored, and no --read-only after --no-read-only', async () => {
    // Each line names the folder that was just set up, so following it doesn't start the default folder's server.
    const folder = ` --config ${JSON.stringify(cfg())}`
    const readOnly = `tdsrv start --read-only${folder}   (or: tdsrv service install${folder} -- --read-only)`
    expect(next(await init())).toEqual([`Next: tdsrv login${folder}`, `Then: ${readOnly}`])
    expect(next(await init('--force', '--no-read-only'))).toEqual([expect.stringMatching(/^Next: tdsrv login/), expect.stringMatching(/^Then: tdsrv start --config \S+   \(orders can be sent/)])
    await login()
    const out = await init('--force', '--no-read-only')
    expect(out).toContain('Login      stored (kept)')
    expect(next(out)).toEqual([expect.stringMatching(/^Next: tdsrv start --config \S+   \(orders can be sent/)])
    expect(next(out).join()).not.toContain('--read-only')
    expect(next(await init('--force'))).toEqual([`Next: ${readOnly}`])
    // A login saved under a master key that is gone is not a login: init says so and asks for it again.
    rmSync(join(cfg(), 'master.key'))
    const lost = await init('--force')
    expect(lost).not.toContain('stored (kept)')
    expect(lost).toContain('Login      stored, but this master key does not open it: save it again with tdsrv login')
    expect(next(lost)).toEqual([`Next: tdsrv login${folder}`, `Then: ${readOnly}`])
    expect((await tdsrv('status')).out).toMatch(/credentials\s+unreadable/)
    // The simulator has no login.
    const sim = await tdsrv('init', '--env', 'simulator', '--config', join(root, 'sim'), '--yes')
    expect(next(sim.out)).toEqual([expect.stringMatching(/^Next: tdsrv start --read-only --config \S+   \(or: tdsrv service install --config \S+ -- --read-only\)$/)])
  })

  it('--no-read-only says that read-only is still on when an app switched it on, and how to turn it off', async () => {
    await init('--read-only')
    expect(await init('--force', '--no-read-only')).toContain('readOnly   off (config)')
    withStore((s) => s.setKv('readOnly', true))
    const out = await init('--force', '--no-read-only')
    expect(out).not.toContain('readOnly   off')
    expect(out).toContain('readOnly   on: an app switched it on (config: off)')
    expect(out).toContain('read-only is still on')
    expect(out).toContain('tdsrv devices grant <device-id> admin')
    expect(next(out).join()).toContain('read-only stays on until it is switched off in the app')
    // The lock of the config comes first, and says so itself.
    expect(await init('--force', '--read-only')).not.toContain('still on')
  })

  it('--force says which of port, address and name it put back to the default', async () => {
    const reset = (out: string) => out.split('\n').filter((l) => l.startsWith('Note: --force'))
    expect(reset(await init('--port', '7421', '--name', 'Desk at home', '--host', '127.0.0.2'))).toEqual([])
    expect(reset(await init('--force', '--port', '7421', '--name', 'Desk at home', '--host', '127.0.0.2'))).toEqual([])
    const out = await init('--force')
    expect(reset(out)).toEqual([
      expect.stringContaining('--host back to "127.0.0.1"; it was "127.0.0.2"'),
      expect.stringContaining('--port back to 7420; it was 7421'),
      expect.stringContaining('--name "Desk at home"')
    ])
    expect(out).toContain('Paired devices look for the server at the old address')
    // Nothing left to say once it is as it was.
    expect(reset(await init('--force'))).toEqual([])
  })
})

describe('orders that are still working', () => {
  it('are named when the server starts read-only and when it stops, from its own record', async () => {
    await init('--port', '0')
    reported('1001', 'Live')
    reported('1002', 'Filled')
    reported('1003', 'Cancelled')
    const locked = await start('--read-only')
    expect(locked.log).toContain('LIVE (read-only, locked)')
    expect(locked.log).toContain('1 order still working when this server last heard from tastytrade: #1001. Read-only: the apps cannot cancel or change an order')
    await locked.stop()
    expect(locked.log).toContain('1 order still working at tastytrade, as far as this server knows: #1001. Stopping this server cancels no order')

    // With trading on the apps can cancel it: only stopping says something.
    const open = await start()
    expect(open.log).not.toContain('still working')
    reported('1004', 'Received')
    await open.stop()
    expect(open.log).toContain('2 orders still working at tastytrade, as far as this server knows: #1001, #1004.')
  }, 60_000)

  it('are not mentioned when there are none', async () => {
    await init('--port', '0')
    reported('1002', 'Filled')
    const run = await start('--read-only')
    await run.stop()
    expect(run.log).toContain('shutting down')
    expect(run.log).not.toContain('still working')
  }, 60_000)

  it('a second start names the ways to stop the first', async () => {
    await init('--port', '0')
    await start()
    const second = await start()
    expect([second.code, second.log]).toEqual([1, expect.stringContaining('stop that one first (Ctrl-C where it runs, or: tdsrv service stop)')])
  }, 60_000)
})

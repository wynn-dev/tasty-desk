import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Store } from '../src/db'
import { DB_FILE } from '../src/paths'
import { loadMasterKey } from '../src/secrets'

// `tdsrv logout` as a real process, with made-up credentials. Nothing here
// connects anywhere: every login is saved with --no-verify and no server with
// a login is started.

const CMD = process.env.TDSRV_BIN ? [resolve(process.env.TDSRV_BIN)] : [process.execPath, resolve(import.meta.dir, '../src/cli.ts')]
const env = { ...process.env, TDSRV_HOME: '', TDSRV_MASTER_KEY: '', TDSRV_MASTER_KEY_FILE: '' }
const SLOTS = ['tastytrade_credentials:production', 'tastytrade_credentials:sandbox']

let root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'tdsrv-logout-'))
})
afterEach(() => rmSync(root, { recursive: true, force: true }))
const cfg = () => join(root, 'cfg')
const data = (...p: string[]) => join(root, 'data', ...p)

async function tdsrv(...args: string[]) {
  const p = Bun.spawn([...CMD, '--config', cfg(), ...args], { env, stdout: 'pipe', stderr: 'pipe', stdin: 'ignore' })
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
  return { code, out, err }
}
const ok = async (...args: string[]) => {
  const r = await tdsrv(...args)
  if (r.code) throw new Error(`tdsrv ${args.join(' ')}: ${r.err}`)
  return r.out
}
const init = (...args: string[]) => ok('init', '--env', 'production', '--data', data(), '--yes', '--read-only', ...args)
const login = async (secret: string, ...args: string[]) => {
  writeFileSync(join(root, 'secret'), `made-up-client-secret-${secret}`)
  writeFileSync(join(root, 'refresh'), `made-up-refresh-token-${secret}`)
  await ok('login', '--no-verify', '--secret-file', join(root, 'secret'), '--refresh-file', join(root, 'refresh'), ...args)
}
const withStore = <T>(f: (s: Store) => T): T => {
  const s = new Store(data())
  try {
    return f(s)
  } finally {
    s.close()
  }
}
const stored = () => withStore((s) => s.secretNames('tastytrade_credentials:'))
const blobs = () => withStore((s) => SLOTS.flatMap((n) => s.getSecret(n) ?? []))

/**
 * What of the stored logins the database files still give away: every login
 * that opens with the master key, and every piece of a ciphertext seen before.
 */
function leftInFiles(before: string[]) {
  const { box } = loadMasterKey(cfg())
  const found: string[] = []
  for (const file of [DB_FILE, `${DB_FILE}-wal`]) {
    if (!existsSync(data(file))) continue
    const bytes = readFileSync(data(file)).toString('latin1')
    // A row holds the ciphertext with its time right behind it, so try every shorter cut too.
    for (const m of bytes.matchAll(/v1:[A-Za-z0-9+/=]{38,}/g))
      for (let cut = 0; cut < 40; cut++)
        for (const slot of SLOTS) {
          try {
            found.push(`${file}: opens as ${slot}: ${box.decrypt(slot, m[0].slice(0, m[0].length - cut)).slice(0, 24)}`)
          } catch {
            // not a login under this key
          }
        }
    for (const blob of before)
      for (let i = 3; i + 16 <= blob.length; i += 4) if (bytes.includes(blob.slice(i, i + 16))) found.push(`${file}: part ${i} of a deleted ciphertext`)
  }
  return found
}

describe('a stored login that the master key does not open', () => {
  const otherKey = Buffer.alloc(32, 9).toString('base64')
  const doctor = async (extra: Record<string, string> = {}) => {
    const p = Bun.spawn([...CMD, '--config', cfg(), 'doctor', '--offline'], { env: { ...env, ...extra }, stdout: 'pipe', stderr: 'pipe', stdin: 'ignore' })
    const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
    return { rows: out.split('\n'), err }
  }

  it('doctor says so, with every other row, when the key is another one', async () => {
    await init()
    await login('1')
    expect((await doctor()).rows.find((l) => /credentials/.test(l))).toMatch(/^\s*ok\s+credentials\s+stored for production/i)
    const r = await doctor({ TDSRV_MASTER_KEY: otherKey })
    expect(r.err).not.toContain('unable to authenticate')
    expect(r.rows.find((l) => /credentials/.test(l))).toMatch(/fail\s+credentials\s+stored, but this master key cannot open them \(key from TDSRV_MASTER_KEY\)/i)
    expect(r.rows.some((l) => /master key\s+from TDSRV_MASTER_KEY/.test(l))).toBe(true)
    expect(r.rows.some((l) => /listen/.test(l))).toBe(true)
  })

  it('doctor does not call a stored login missing when no key was loaded', async () => {
    await init()
    await login('1')
    chmodSync(join(cfg(), 'master.key'), 0o644)
    const row = (await doctor()).rows.find((l) => /credentials/.test(l))
    expect(row).toMatch(/credentials\s+stored for production, not checked: no master key/)
    expect(row).not.toContain('tdsrv login')
  })

  it('start says so in its first lines', async () => {
    await init('--port', '0')
    await login('1')
    // With a key that cannot open the login the server has no credentials and connects nowhere.
    const p = Bun.spawn([...CMD, 'start', '--config', cfg(), '--read-only'], { env: { ...env, TDSRV_MASTER_KEY: otherKey }, stdout: 'pipe', stderr: 'pipe', stdin: 'ignore' })
    try {
      let log = ''
      const d = new TextDecoder()
      for await (const c of p.stdout) {
        log += d.decode(c, { stream: true })
        if (log.includes('Pair a device')) break
      }
      expect(log).toMatch(/\n  credentials  stored, but this master key cannot open them \(key from TDSRV_MASTER_KEY\)\. Start with the key they were saved with, or save them again: tdsrv login\n/)
    } finally {
      p.kill('SIGKILL')
      await p.exited
    }
  })
})

describe('after tdsrv logout', () => {
  it('nothing in the database files opens with the master key', async () => {
    await init()
    await login('1')
    const before = blobs()
    expect(leftInFiles(before)).not.toEqual([]) // the check finds a stored login
    const out = await ok('logout')
    expect(out).toContain(`Removed the stored tastytrade login for production from ${data()}.`)
    expect(out).toContain('delete its grant on my.tastytrade.com')
    expect(leftInFiles(before)).toEqual([])
    expect(await ok('status')).toMatch(/credentials\s+missing/)
  })

  it('nothing is left while another connection has the database open, as a running server has', async () => {
    await init()
    await login('1')
    await login('2-longer-than-the-first-one')
    const before = blobs()
    const server = new Store(data())
    try {
      server.getKv('readOnly')
      expect((await tdsrv('logout')).code).toBe(0)
      expect(leftInFiles(before)).toEqual([])
      // and that connection goes on working
      server.setKv('seen', 1)
      expect(server.getSecret(SLOTS[0])).toBeUndefined()
    } finally {
      server.close()
    }
    expect(leftInFiles(before)).toEqual([])
  })

  it('a login that a version before this one deleted is gone too', async () => {
    await init()
    await login('an-old-login-of-some-length')
    const before = blobs()
    withStore((s) => {
      s.db.exec('PRAGMA secure_delete = OFF')
      s.db.query('DELETE FROM secrets').run() // what logout was
    })
    expect(leftInFiles(before)).not.toEqual([])
    expect(await ok('logout')).toContain(`No tastytrade login was stored in ${data()}: nothing was removed.`)
    expect(leftInFiles(before)).toEqual([])
  })

  it('every stored login is removed and named, whatever the config says now', async () => {
    await init()
    await login('1')
    await login('2', '--env', 'sandbox')
    const before = blobs()
    expect(stored()).toEqual(SLOTS)
    // The config now names the simulator; the logins are still in the live data folder.
    await init('--force', '--env', 'simulator')
    expect(await ok('logout')).toContain(`Removed the stored tastytrade login for production and sandbox from ${data()}.`)
    expect(stored()).toEqual([])
    expect(leftInFiles(before)).toEqual([])
    expect(withStore((s) => s.recentAudit('cli', 1)[0])).toMatchObject({ tool: 'logout', args: 'production,sandbox' })
  })

  it('says that a copy may be left when the files could not be cleaned', () => {
    const s = new Store(root)
    const reader = new Store(root)
    try {
      s.setSecret(SLOTS[0], 'v1:made-up')
      s.db.exec('PRAGMA busy_timeout = 50')
      reader.db.exec('BEGIN; SELECT * FROM secrets;') // a connection that keeps reading
      s.deleteSecret(SLOTS[0])
      expect(s.eraseDeleted()).toBe(false)
      reader.db.exec('COMMIT')
      expect(s.eraseDeleted()).toBe(true)
    } finally {
      reader.close()
      s.close()
    }
  })

  it('claims no deletion when it made none', async () => {
    await init()
    let r = await tdsrv('logout')
    expect(r).toMatchObject({ code: 0, out: expect.stringContaining('No tastytrade login was stored') })

    await login('1')
    r = await tdsrv('logout', '--simulator')
    expect(r.code).toBe(0)
    expect(r.out).toContain('The simulator has no tastytrade login: nothing was removed.')
    expect(r.out).toContain(`The login for production is still stored in ${data()}. To remove it: tdsrv logout --config`)
    expect(r.out).not.toMatch(/Removed|Deleted/)
    expect(stored()).toEqual([SLOTS[0]])

    await ok('logout')
    r = await tdsrv('logout')
    expect(r.out).toContain('nothing was removed')
    expect(r.out).not.toMatch(/Removed|Deleted|grant/)
  })
})

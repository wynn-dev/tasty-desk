import { afterAll, afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { Database } from 'bun:sqlite'
import { generateKeyPairSync } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ServerUpdate } from '@tasty-desk/protocol'
import { databaseCopy, endTrial, placeProgram, programFiles, startedAsTrial, swapIn, undoneTrial } from '../src/update/files'
import { marketsClosed } from '../src/update/hours'
import { replaceProgram, startCannot, updateReport } from '../src/update/command'
import { assetName, download, findRelease, isHigher } from '../src/update/release'
import { readState, Updater, type LostOrder, type UpdaterOptions } from '../src/update/updater'
import { RELEASE_KEY } from '../src/version'
import { ASSET, fakeReleases, says } from './fakeReleases'
import { waitFor } from './helpers'

const HOUR = 3_600_000
const root = mkdtempSync(join(tmpdir(), 'tdsrv-update-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))
let n = 0
const folder = () => {
  const d = join(root, `t${n++}`)
  mkdirSync(d)
  return d
}

let gh: ReturnType<typeof fakeReleases>
beforeEach(() => void (gh = fakeReleases()))
afterEach(() => gh.stop())

/** What a server of 1.0.0 would put in place: the program that got through every check. */
async function get(name = ASSET) {
  const to = join(folder(), 'tdsrv')
  const { release } = await findRelease({ api: gh.api, key: gh.key, running: '1.0.0', name })
  if (!release) return null
  try {
    await download(release, to, { stallMs: 200 })
  } catch (e) {
    expect(existsSync(to)).toBe(false)
    throw e
  }
  return readFileSync(to, 'utf8')
}

describe('which release is installed', () => {
  it('the newest finished one, whatever order GitHub lists them in', async () => {
    gh.releases = [{ version: '1.2.0' }, { version: '1.10.0' }, { version: '1.9.9' }]
    expect(await get()).toBe(says('1.10.0'))
  })

  it('never edge, a pre-release, a draft, an older one or the same', async () => {
    gh.releases = [{ version: '9.0.0', tag: 'edge' }, { version: '9.0.1', prerelease: true }, { version: '9.0.2', draft: true }, { version: '9.0.3', tag: 'v9.0.3-rc1' }, { version: '0.9.9' }, { version: '1.0.0' }]
    expect(await get()).toBeNull()
    gh.releases.push({ version: '9.0.4', tag: 'edge', prerelease: true })
    expect(await get()).toBeNull()
  })

  it('compares versions by number', () => {
    expect([isHigher('0.2.10', '0.2.9'), isHigher('1.0.0', '0.99.99'), isHigher('0.2.9', '0.2.10'), isHigher('0.2.9', '0.2.9')]).toEqual([true, true, false, false])
  })

  it('has a program only for the computers one is built for', async () => {
    expect([assetName('linux', 'x64'), assetName('linux', 'arm64'), assetName('darwin', 'arm64'), assetName('darwin', 'x64'), assetName('win32', 'x64')]).toEqual(['tdsrv-linux-x64', 'tdsrv-linux-arm64', 'tdsrv-darwin-arm64', undefined, undefined])
    // A release of the Mac app alone.
    gh.releases = [{ version: '2.0.0', assets: (a) => delete a[ASSET] }, { version: '1.5.0' }]
    expect(await get()).toBe(says('1.5.0'))
  })
})

describe('what is refused', () => {
  const other = generateKeyPairSync('ed25519').privateKey
  const flip = (s: string | Uint8Array) => String(s).replace(/^[0-9a-f]/m, (c) => (c === '0' ? '1' : '0'))
  it.each([
    ['no signature', { assets: (a) => delete a['SHA256SUMS.sig'] }, /not signed/],
    ['no checksums', { assets: (a) => delete a.SHA256SUMS }, /not signed/],
    ['an empty signature', { assets: (a) => (a['SHA256SUMS.sig'] = '') }, /signature .* not valid/],
    ['a signature that is no base64', { assets: (a) => (a['SHA256SUMS.sig'] = '<html>Not found</html>') }, /signature .* not valid/],
    ['the signature of another key', { signedWith: other }, /signature .* not valid/],
    ['a checksum changed after the signature', { assets: (a) => (a.SHA256SUMS = flip(a.SHA256SUMS)) }, /signature .* not valid/],
    ['a version changed after the signature', { signedAs: '1.0.0', assets: (a) => (a.SHA256SUMS = String(a.SHA256SUMS).replace('1.0.0', '2.0.0')) }, /signature .* not valid/],
    ['an old signed release under a new number', { program: says('0.9.0'), signedAs: '0.9.0' }, /signed for another version/],
    ['a program that is not the signed one', { program: says('2.0.0'), served: says('2.0.0 ') }, /not the signed one/],
    ['a program that is longer than announced', { program: says('2.0.0'), served: `${says('2.0.0')}#` }, /not the signed one/],
    ['a signed program that says it is another version', { program: says('1.5.0') }, /another version/],
    ['a signed program that does not run here', { program: '\x7fELF nonsense' }, /does not run here/]
  ] as [string, Partial<(typeof gh.releases)[0]>, RegExp][])('%s', async (_, wrong, why) => {
    gh.releases = [{ version: '2.0.0', ...wrong }]
    await expect(get()).rejects.toThrow(why)
  })

  it('a signed list without a program for this computer', async () => {
    gh.releases = [{ version: '2.0.0', assets: (a) => (a['tdsrv-darwin-arm64'] = 'x') }]
    await expect(get('tdsrv-darwin-arm64')).rejects.toThrow(/no checksum for tdsrv-darwin-arm64/)
  })

  it('runs nothing before its checksum is right', async () => {
    const ran = join(folder(), 'ran')
    gh.releases = [{ version: '2.0.0', served: `#!/bin/sh\ntouch ${ran}\necho 2.0.0\n` }]
    await expect(get()).rejects.toThrow(/not the signed one/)
    expect(existsSync(ran)).toBe(false)
  })
})

describe('a bad connection', () => {
  const program = (r: () => Response) => (gh.answer = (p) => (p.endsWith(ASSET) ? r() : undefined))
  beforeEach(() => void (gh.releases = [{ version: '2.0.0' }]))

  it('a download that stops arriving, breaks off or is cut short', async () => {
    program(() => new Response(new ReadableStream({ start: (c) => c.enqueue('#!/bin') })))
    await expect(get()).rejects.toThrow(/broke off/)
    program(() => new Response('#!/bin'))
    await expect(get()).rejects.toThrow(/not the signed one/)
    program(() => new Response(new ReadableStream({ start: (c) => (c.enqueue('#!/bin'), void setTimeout(() => gh.stop(), 20)) })))
    await expect(get()).rejects.toThrow(/broke off/)
  })

  it('a disk that fills up on the way', async () => {
    const to = join(folder(), 'tdsrv')
    symlinkSync('/dev/full', to)
    const { release } = await findRelease({ api: gh.api, key: gh.key, running: '1.0.0', name: ASSET })
    await expect(download(release!, to)).rejects.toThrow(/disk filled up/)
    expect(existsSync(to)).toBe(false)
  })

  it('GitHub unreachable, busy, or answering something else', async () => {
    gh.answer = () => new Response('slow down', { status: 429 })
    await expect(get()).rejects.toThrow(/HTTP 429/)
    gh.answer = () => new Response('<html>')
    await expect(get()).rejects.toThrow(/list of releases/)
    gh.answer = () => Response.json({ message: 'x' })
    await expect(get()).rejects.toThrow(/list of releases/)
    gh.stop()
    await expect(get()).rejects.toThrow(/Could not reach GitHub/)
  })
})

describe('US markets are closed', () => {
  // 2026-12-28 is a Monday; New York is at UTC-5 in winter and UTC-4 in summer.
  it.each([
    ['Monday 17:20, futures pause and stocks trade after hours', '2026-12-28T22:20:00Z', false],
    ['Monday noon', '2026-12-28T17:00:00Z', false],
    ['Tuesday 03:00, futures trade', '2026-12-29T08:00:00Z', false],
    ['Friday 17:20, stocks trade after hours', '2027-01-01T22:20:00Z', false],
    ['Friday 20:05', '2027-01-02T01:05:00Z', true],
    ['Saturday', '2027-01-02T17:00:00Z', true],
    ['Sunday 17:44', '2027-01-03T22:44:00Z', true],
    ['Sunday 17:45', '2027-01-03T22:45:00Z', false],
    ['a Friday in summer, 20:04', '2026-07-11T00:04:00Z', false],
    ['a Friday in summer, 20:05', '2026-07-11T00:05:00Z', true]
  ])('%s: %s %p', (_, at, closed) => expect(marketsClosed(Date.parse(at))).toBe(closed))
})

/** An updater of version 1.0.0 whose server is quiet and whose markets are closed, unless a test says otherwise. */
function updater(o: Partial<UpdaterOptions> = {}) {
  const dir = folder()
  const program = join(folder(), 'tdsrv')
  writeFileSync(program, says('1.0.0'), { mode: 0o755 })
  const files = placeProgram(program, dir)
  const t = { files, now: Date.parse('2027-01-02T17:00:00Z'), sending: null as string | null, lost: [] as LostOrder[], open: null as string | null, installed: [] as string[], states: [] as string[], log: [] as string[] }
  gh.clock = () => t.now
  const options: UpdaterOptions = {
    version: '1.0.0',
    asset: ASSET,
    files,
    automatic: true,
    api: gh.api,
    key: gh.key,
    quiet: { sending: () => t.sending, lost: () => t.lost, open: () => t.open },
    install: async (v) => (t.installed.push(`${v.from} ${v.to}`), new Promise(() => {})),
    databaseBytes: () => 0,
    changed: (u) => t.states.push(u.state),
    log: (l) => t.log.push(l),
    timing: { first: 0, tick: 5, stall: 200 },
    now: () => t.now,
    ...o
  }
  const make = () => {
    const u = new Updater(options)
    running.push(u)
    u.start()
    return u
  }
  return Object.assign(t, { options, make, u: make() })
}
const running: Updater[] = []
afterEach(() => running.splice(0).forEach((u) => u.stop()))
const reaches = (u: Updater, state: ServerUpdate['state']) => waitFor(() => u.view.state === state && u.view, 3000, `${state}, but it is ${JSON.stringify(u.view)}`)
const stays = async (t: ReturnType<typeof updater>, reason: RegExp) => {
  expect((await reaches(t.u, 'waiting')).reason).toMatch(reason)
  await Bun.sleep(60)
  expect(t.u.view.reason).toMatch(reason)
  expect(t.installed).toEqual([])
}

describe('when a server updates itself', () => {
  // The clock of the test is a week in the future, so GitHub's has to be too.
  beforeEach(() => {
    gh.releases = [{ version: '2.0.0' }]
  })
  const real = Date.now
  beforeEach(() => void (Date.now = () => Date.parse('2027-01-02T17:00:00Z')))
  afterEach(() => void (Date.now = real))

  it('installs once when markets are closed and nothing is going on', async () => {
    const t = updater()
    await waitFor(() => t.installed.length, 3000)
    await Bun.sleep(50)
    expect(t.installed).toEqual(['1.0.0 2.0.0'])
    expect(t.u.view).toMatchObject({ state: 'installing', latest: '2.0.0', version: '1.0.0' })
    expect(readFileSync(t.files.next, 'utf8')).toBe(says('2.0.0'))
    expect(readFileSync(t.files.program, 'utf8')).toBe(says('1.0.0'))
  })

  it('has it ready early, and waits for the markets', async () => {
    const t = updater({ now: () => Date.parse('2026-12-28T17:00:00Z') })
    await stays(t, /^It installs by itself this weekend while markets are closed \(Friday 8:05 PM/)
    expect(t.u.view.fix).toBeUndefined()
    expect(t.log.at(-1)).toMatch(/^Update: version 2\.0\.0 is ready\. It installs .* To install it now: tdsrv update/)
    expect(readFileSync(t.files.next, 'utf8')).toBe(says('2.0.0'))
  })

  it.each([
    ['something is being sent', (t) => (t.sending = 'The order "Buy 1 AAPL" is being sent.'), /being sent/],
    ['a review is open', (t) => (t.open = 'An order review is open.'), /review is open/],
    ['the outcome of an order is unknown', (t) => (t.lost = [{ id: 'a', name: 'the order "Buy 1 AAPL" from Jan 2, 11:59 AM' }]), /The outcome of the order "Buy 1 AAPL" from Jan 2, 11:59 AM is unknown\. .* until that is settled, or until Jan 3/]
  ] as [string, (t: ReturnType<typeof updater>) => void, RegExp][])('waits while %s, and goes on after it', async (_, busy, reason) => {
    const t = updater({ timing: { first: 60, tick: 5 } })
    busy(t)
    await stays(t, reason)
    Object.assign(t, { sending: null, open: null, lost: [] })
    await waitFor(() => t.installed.length, 3000)
  })

  it('waits when the clock is wrong by more than the market hours can stand', async () => {
    gh.clock = () => Date.parse('2027-01-05T17:00:00Z')
    const t = updater()
    gh.clock = () => Date.parse('2027-01-05T17:00:00Z')
    await stays(t, /clock and GitHub's differ/)
  })

  it('does nothing by itself when it is turned off, and only says so', async () => {
    const t = updater({ automatic: false })
    await Bun.sleep(60)
    expect(gh.asked).toEqual([])
    expect(await t.u.check()).toMatchObject({ state: 'available', latest: '2.0.0', canUpdate: true, automatic: false })
    await Bun.sleep(40)
    expect(existsSync(t.files.next)).toBe(false)
    t.u.request()
    await waitFor(() => t.installed.length, 3000)
  })

  it('started by hand, it only says that there is one', async () => {
    const t = updater({ files: undefined, cannot: { why: 'Started by hand.', fix: 'tdsrv update' } })
    expect(await reaches(t.u, 'available')).toMatchObject({ canUpdate: false, cannot: 'Started by hand.', fix: 'tdsrv update' })
    t.u.request()
    await Bun.sleep(40)
    expect(t.installed).toEqual([])
    expect(t.log.join()).toContain('version 2.0.0 is out. Started by hand. To update: tdsrv update')
  })

  it('says how to fix a folder it cannot write to', () => {
    const t = updater()
    t.u.stop()
    chmodSync(t.files.dir, 0o500)
    const u = t.make()
    chmodSync(t.files.dir, 0o700)
    if (process.getuid?.() !== 0) expect(u.view).toMatchObject({ canUpdate: false, fix: `sudo chown -R "$USER" ${JSON.stringify(t.files.dir)}` })
  })

  it('a release it refuses changes nothing and is said in words', async () => {
    gh.releases = [{ version: '2.0.0', served: 'x' }]
    const t = updater()
    expect(await reaches(t.u, 'failed')).toMatchObject({ reason: expect.stringMatching(/not the signed one/), fix: expect.stringMatching(/^Nothing to do/) })
    await Bun.sleep(40)
    expect(t.installed).toEqual([])
    expect(existsSync(t.files.next)).toBe(false)
  })

  it('a disk too full for the copy of the database', async () => {
    const t = updater({ databaseBytes: () => 1e18 })
    expect((await reaches(t.u, 'failed')).reason).toMatch(/disk is too full/)
    expect(t.installed).toEqual([])
  })

  it('does not install what was changed on the disk after its check', async () => {
    const t = updater({ now: () => Date.parse('2026-12-28T17:00:00Z') })
    await reaches(t.u, 'waiting')
    t.u.stop()
    writeFileSync(t.files.next, 'x')
    const u = t.make()
    await waitFor(() => readFileSync(t.files.next, 'utf8') === says('2.0.0'), 3000)
    await reaches(u, 'waiting')
  })

  it('nor what was changed while the same server waited for an order', async () => {
    const t = updater()
    t.u.stop()
    t.sending = 'The order "Buy 1 AAPL" is being sent.'
    t.u = t.make()
    await reaches(t.u, 'waiting')
    writeFileSync(t.files.next, 'x')
    t.sending = null
    expect((await reaches(t.u, 'failed')).reason).toMatch(/changed on the disk/)
    expect(t.installed).toEqual([])
    t.u.request()
    await waitFor(() => t.installed.length, 3000)
    expect(readFileSync(t.files.next, 'utf8')).toBe(says('2.0.0'))
  })

  it.each([
    ['a download that fails', (p) => p.endsWith(ASSET), 0],
    ['a look right before installing that fails', () => true, 100]
  ] as [string, (p: string) => boolean, number][])('waits half an hour after %s, unless somebody asks', async (_, failing, fresh) => {
    let closed = !fresh
    const t = updater({ timing: { first: 0, tick: 5, ...(fresh && { fresh }) }, now: () => Date.parse(closed ? '2027-01-02T17:00:00Z' : '2026-12-28T17:00:00Z') })
    if (fresh) await reaches(t.u, 'waiting')
    await Bun.sleep(fresh * 1.5)
    gh.answer = (p) => (failing(p) ? new Response('busy', { status: 503 }) : undefined)
    const before = gh.asked.length
    closed = true
    await waitFor(() => t.log.some((l) => l.includes('HTTP 503')), 3000)
    await Bun.sleep(100)
    expect(gh.asked.slice(before).filter(failing).length).toBe(1)
    expect(t.log.filter((l) => l.includes('HTTP 503'))).toHaveLength(1)
    expect(t.u.view.state).not.toBe('downloading')
    gh.answer = () => undefined
    t.u.request()
    await waitFor(() => t.installed.length, 3000)
  })

  describe('asked for by somebody', () => {
    const asked = (o: Partial<UpdaterOptions> = {}) => updater({ now: () => Date.parse('2026-12-28T17:00:00Z'), ...o })

    it('does not wait for the markets or an open review', async () => {
      const t = asked()
      t.open = 'An order review is open.'
      await reaches(t.u, 'waiting')
      expect(t.u.request().requested).toBe(true)
      await waitFor(() => t.installed.length, 3000)
    })

    it('waits for what is being sent, says so, and gives up in the end', async () => {
      const t = asked({ timing: { first: 0, tick: 5, giveUp: 150 } })
      t.sending = 'The order "Buy 1 AAPL" is being sent.'
      t.u.request()
      expect(await reaches(t.u, 'waiting')).toMatchObject({ requested: true, reason: t.sending })
      expect(await reaches(t.u, 'failed')).toMatchObject({ requested: false, reason: expect.stringMatching(/being sent\. The request was dropped/), fix: expect.stringMatching(/^Ask again later/) })
      t.sending = null
      await Bun.sleep(60)
      expect(t.installed).toEqual([])
    })

    it('a second time, or by two at once, does nothing more', async () => {
      const t = asked()
      t.u.request()
      t.u.request()
      writeFileSync(t.files.request, '')
      await waitFor(() => t.installed.length && !existsSync(t.files.request), 3000)
      t.u.request()
      await Bun.sleep(40)
      expect(t.installed).toEqual(['1.0.0 2.0.0'])
      expect(gh.asked.filter((p) => p.endsWith(ASSET))).toHaveLength(1)
    })

    it('says that there is nothing newer', async () => {
      gh.releases = [{ version: '1.0.0' }]
      const t = asked()
      t.u.request()
      expect(await reaches(t.u, 'current')).toMatchObject({ requested: false })
    })

    it('by `tdsrv update`, during a download too', async () => {
      let go = () => {}
      gh.answer = (p) => (p.endsWith(ASSET) ? new Response(new ReadableStream({ start: (c) => (c.enqueue(says('2.0.0').slice(0, 5)), void (go = () => (c.enqueue(says('2.0.0').slice(5)), c.close()))) })) : undefined)
      const t = asked({ timing: { first: 0, tick: 5, stall: 3000 } })
      await reaches(t.u, 'downloading')
      writeFileSync(t.files.request, '')
      await waitFor(() => readState(t.files).status?.requested, 1000)
      expect(existsSync(t.files.request)).toBe(false)
      go()
      await waitFor(() => t.installed.length, 3000)
    })
  })

  describe('a lost order', () => {
    const lost = [{ id: 'a', name: 'the order "Buy 1 AAPL"' }]
    const after = (hours: number, o: Partial<UpdaterOptions> = {}) => {
      const t = updater({ timing: { first: 60_000, tick: 5 }, ...o })
      t.u.stop()
      t.lost = lost
      writeFileSync(t.files.state, JSON.stringify({ lost: { a: hours * HOUR } }))
      t.options.timing = { first: 0, tick: 5 }
      t.u = t.make()
      return t
    }

    it('holds back a requested update too', async () => {
      const t = after(1)
      t.u.request()
      await stays(t, /unknown/)
    })

    it('no longer after 24 hours', async () => {
      const t = after(24)
      await waitFor(() => t.installed.length, 3000)
    })

    it('is never older because a clock says so', async () => {
      const t = after(23, { now: () => Date.parse('2028-01-01T17:00:00Z') })
      t.u.request()
      await stays(t, /unknown/)
      // One this server hears of for the first time starts at nothing.
      expect(readState(t.files).lost!.a).toBeLessThan(23.1 * HOUR)
      t.lost = [...lost, { id: 'b', name: 'the cancel of order 7' }]
      await waitFor(() => readState(t.files).lost?.b !== undefined, 2000)
      expect(readState(t.files).lost!.b).toBeLessThan(HOUR)
    })
  })

  it('does not try again by itself what failed here, but does so when asked, and takes the next one', async () => {
    const t = updater({ timing: { first: 60_000, tick: 5 } })
    t.u.stop()
    writeFileSync(t.files.failed, `1.0.0\n2.0.0\n${t.files.dir}/tdsrv.db\n`)
    writeFileSync(t.files.error, 'the database does not open')
    t.options.timing = { first: 0, tick: 5 }
    t.u = t.make()
    expect(await reaches(t.u, 'failed')).toMatchObject({ reason: expect.stringMatching(/2\.0\.0 is not installed by itself, because it failed here before: the database does not open/), last: { from: '1.0.0', to: '2.0.0', result: 'went_back', reason: 'the database does not open.' } })
    expect(existsSync(t.files.failed)).toBe(false)
    // Not after a restart either.
    t.u.stop()
    t.u = t.make()
    await reaches(t.u, 'failed')
    await Bun.sleep(40)
    expect(t.installed).toEqual([])
    t.u.request()
    await waitFor(() => t.installed.length, 3000)
    t.u.stop()
    gh.releases = [{ version: '2.0.0' }, { version: '2.0.1' }]
    t.u = t.make()
    await waitFor(() => t.installed.length === 2, 3000)
    expect(t.installed[1]).toBe('1.0.0 2.0.1')
  })

  it('says after the restart that it worked', () => {
    const t = updater({ timing: { first: 60_000, tick: 5 } })
    t.u.stop()
    writeFileSync(t.files.state, JSON.stringify({ installing: { from: '1.0.0', to: '2.0.0' } }))
    t.options.version = '2.0.0'
    expect(t.make().view.last).toMatchObject({ from: '1.0.0', to: '2.0.0', result: 'updated' })
  })
})

// The real `tdsrv-service`, with programs that write down that they were started.
describe('the way in and the way back', () => {
  const setup = () => {
    const dir = folder()
    const src = join(folder(), 'tdsrv')
    const started = (v: string) => `#!/bin/sh\necho ${v} "$@" >> ${dir}/started\n`
    writeFileSync(src, started('old'), { mode: 0o755 })
    const f = placeProgram(src, dir)
    writeFileSync(f.next, started('new'), { mode: 0o755 })
    const db = join(dir, 'tdsrv.db')
    const open = (sql?: string) => {
      const d = new Database(db, { create: true })
      d.exec('PRAGMA journal_mode = WAL')
      d.exec('CREATE TABLE IF NOT EXISTS t (v TEXT)')
      if (sql) d.exec(sql)
      const rows = (d.query('SELECT v FROM t').all() as { v: string }[]).map((r) => r.v)
      d.close()
      return rows
    }
    open("INSERT INTO t VALUES ('before')")
    const run = () => {
      Bun.spawnSync([f.run, 'start', '--config', '/x y'], { stdio: ['ignore', 'ignore', 'ignore'] })
      return readFileSync(join(dir, 'started'), 'utf8').trim().split('\n').at(-1)
    }
    const swap = () => {
      // Its lock on the database goes with the process, as in the real one.
      const r = Bun.spawnSync([process.execPath, '-e', `import { programFiles, swapIn } from ${JSON.stringify(join(import.meta.dir, '../src/update/files.ts'))}; swapIn(programFiles(${JSON.stringify(dir)}), { from: '1.0.0', to: '2.0.0' }, ${JSON.stringify(db)}); process.exit(75)`])
      expect(r.stderr.toString()).toBe('')
      expect(r.exitCode).toBe(75)
    }
    return { f, db, open, run, swap }
  }

  it('starts the new version, and keeps what it writes once it works', () => {
    const { f, db, open, run, swap } = setup()
    swap()
    expect(statSync(f.trial).mode & 0o777).toBe(0o600)
    expect(run()).toBe('new start --config /x y')
    const trial = startedAsTrial(f, '2.0.0')!
    expect(trial).toEqual({ from: '1.0.0', to: '2.0.0', db })
    endTrial(f, trial)
    open("INSERT INTO t VALUES ('order')")
    for (let i = 0; i < 3; i++) expect(run()).toStartWith('new')
    expect(open()).toEqual(['before', 'order'])
    expect(existsSync(databaseCopy(db))).toBe(false)
    expect(existsSync(f.previous)).toBe(true)
  })

  it('goes back to the old version and its database when it is started a second time', () => {
    const { f, db, open, run, swap } = setup()
    swap()
    expect(run()).toStartWith('new')
    expect(open("INSERT INTO t VALUES ('changed by the new version')")).toHaveLength(2)
    writeFileSync(f.error, 'it did not work')
    expect(run()).toStartWith('old')
    expect(open()).toEqual(['before'])
    expect(undoneTrial(f)).toMatchObject({ from: '1.0.0', to: '2.0.0', error: 'it did not work' })
    expect(startedAsTrial(f, '1.0.0')).toBeNull()
    for (let i = 0; i < 2; i++) expect(run()).toStartWith('old')
    expect(existsSync(databaseCopy(db))).toBe(false)
  })

  it('goes back too when the new version ends without an error before it showed that it works', () => {
    const { f, open, run, swap } = setup()
    swap()
    // Only a start that fails is followed by another one, with systemd and with launchd.
    expect(Bun.spawnSync([f.run, 'start'], { stdio: ['ignore', 'ignore', 'ignore'] }).exitCode).toBe(75)
    expect(run()).toStartWith('old')
    expect(open()).toEqual(['before'])
  })

  it('passes a stop on to a version on trial, and its exit code when it worked', async () => {
    const { f, swap } = setup()
    const program = (then: string) => `#!/bin/sh\ntrap 'echo stopped >> ${f.dir}/started; exit 0' TERM\n${then}\nwhile :; do sleep 0.05; done\n`
    writeFileSync(f.next, program(`touch ${f.dir}/up`), { mode: 0o755 })
    swap()
    const p = Bun.spawn([f.run, 'start'], { stdio: ['ignore', 'ignore', 'ignore'] })
    await waitFor(() => existsSync(join(f.dir, 'up')), 3000)
    endTrial(f, startedAsTrial(f, '2.0.0')!)
    p.kill('SIGTERM')
    expect(await p.exited).toBe(0)
    expect(readFileSync(join(f.dir, 'started'), 'utf8')).toBe('stopped\n')
  })

  it('leaves no server behind that hangs when it is stopped, also long after the update', async () => {
    const { f, swap } = setup()
    const pid = join(f.dir, 'pid')
    writeFileSync(f.next, `#!/bin/sh\ntrap '' TERM\necho $$ > ${pid}.tmp\nmv ${pid}.tmp ${pid}\nwhile :; do sleep 0.05; done\n`, { mode: 0o755 })
    swap()
    const p = Bun.spawn([f.run, 'start'], { stdio: ['ignore', 'ignore', 'ignore'] })
    await waitFor(() => existsSync(pid), 3000)
    endTrial(f, startedAsTrial(f, '2.0.0')!)
    const at = performance.now()
    p.kill('SIGTERM')
    expect(await Promise.race([p.exited, Bun.sleep(8000)])).toBe(0)
    // launchd gives it 5 seconds
    expect(performance.now() - at).toBeLessThan(5000)
    expect(() => process.kill(Number(readFileSync(pid, 'utf8')), 0)).toThrow()
  }, 15_000)

  it('stays stopped when it is stopped during the trial, and goes back at the next start', async () => {
    const { f, open, run, swap } = setup()
    writeFileSync(f.next, `#!/bin/sh\ntrap 'exit 0' TERM\ntouch ${f.dir}/up\nwhile :; do sleep 0.05; done\n`, { mode: 0o755 })
    swap()
    const p = Bun.spawn([f.run, 'start'], { stdio: ['ignore', 'ignore', 'ignore'] })
    await waitFor(() => existsSync(join(f.dir, 'up')), 3000)
    p.kill('SIGTERM')
    // Only an exit that isn't 0 is followed by another start.
    expect(await p.exited).toBe(0)
    expect(run()).toStartWith('old')
    expect(open()).toEqual(['before'])
  })

  it('stays stopped when the stop comes before the server is started, in the trial and on the way back', () => {
    for (const sh of [['sh'], ['bash', '--posix']]) {
      const { f, open, run, swap } = setup()
      writeFileSync(f.next, `#!/bin/sh\nexec sleep 20\n`, { mode: 0o755 })
      swap()
      const bin = folder()
      writeFileSync(join(bin, 'sync'), '#!/bin/sh\nkill -TERM "$PPID"\n', { mode: 0o755 })
      const stopped = () => {
        const at = performance.now()
        const p = Bun.spawnSync([...sh, f.run, 'start'], { env: { PATH: `${bin}:${process.env.PATH}` }, stdio: ['ignore', 'ignore', 'ignore'] })
        expect(performance.now() - at).toBeLessThan(5000)
        return [p.signalCode ?? null, p.exitCode]
      }
      expect(stopped()).toEqual([null, 0])
      expect(existsSync(f.started)).toBe(true)
      expect(stopped()).toEqual([null, 0])
      // Neither version was left running or started by itself.
      expect(existsSync(join(f.dir, 'started'))).toBe(false)
      expect(run()).toStartWith('old')
      expect(open()).toEqual(['before'])
    }
  }, 25_000)

  it('a power loss on the way back: it goes on where it was', () => {
    // Before the database, after it, and after the program.
    for (const done of [0, 1, 2]) {
      const { f, db, open, run, swap } = setup()
      swap()
      run()
      open("INSERT INTO t VALUES ('new')")
      if (done > 0) Bun.spawnSync(['sh', '-c', 'rm -f "$1-wal" "$1-shm"; mv "$1.before-update" "$1"', 'sh', db])
      if (done > 1) Bun.spawnSync(['mv', f.previous, f.program])
      expect(run()).toStartWith('old')
      expect(open()).toEqual(['before'])
      expect(existsSync(f.trial)).toBe(false)
    }
  })

  it('a power loss before the program was swapped: the old version runs, and what it writes stays', () => {
    const { f, open, run } = setup()
    writeFileSync(databaseCopy(join(f.dir, 'tdsrv.db')), 'copy')
    expect(run()).toStartWith('old')
    // With the trial written, and still the old program in place.
    writeFileSync(f.trial, `1.0.0\n2.0.0\n${join(f.dir, 'tdsrv.db')}\n`)
    expect(run()).toStartWith('old')
    expect(startedAsTrial(f, '1.0.0')).toBeNull()
    open("INSERT INTO t VALUES ('order')")
    expect(run()).toStartWith('old')
    expect(open()).toEqual(['before', 'order'])
  })

  it('a failed swap leaves everything as it was', () => {
    const { f, db, open, run } = setup()
    rmSync(f.next)
    expect(() => swapIn(f, { from: '1.0.0', to: '2.0.0' }, db)).toThrow()
    expect([existsSync(f.trial), existsSync(databaseCopy(db))]).toEqual([false, false])
    expect(run()).toStartWith('old')
    expect(open("INSERT INTO t VALUES ('order')")).toEqual(['before', 'order'])
  })

  it('works in a folder with spaces and quotes in its name', () => {
    const dir = join(folder(), `it's a "desk" $HOME`)
    const src = join(folder(), 'tdsrv')
    writeFileSync(src, `#!/bin/sh\necho "$TDSRV_SERVICE_DIR"\n`, { mode: 0o755 })
    const f = placeProgram(src, dir)
    expect(Bun.spawnSync([f.run]).stdout.toString()).toBe(`${dir}\n`)
    expect(programFiles(dir)).toEqual(f)
  })
})

describe('a system-wide service', () => {
  it('can still run its program after `sudo tdsrv update`', async () => {
    gh.releases = [{ version: '2.0.0' }]
    const program = join(folder(), 'tdsrv')
    writeFileSync(program, says('1.0.0'))
    chmodSync(program, 0o755)
    const { release } = await findRelease({ api: gh.api, key: gh.key, running: '1.0.0', name: ASSET })
    await replaceProgram(release!, program, () => {}, '')
    expect(readFileSync(program, 'utf8')).toBe(says('2.0.0'))
    expect(statSync(program).mode & 0o7777).toBe(0o755)
    expect(readFileSync(`${program}.previous`, 'utf8')).toBe(says('1.0.0'))
  })

  it.skipIf(process.getuid?.() === 0)("starts when root's record of it can't be read, and says how to update", () => {
    const dir = folder()
    writeFileSync(join(dir, 'service.json'), '{}', { mode: 0o000 })
    const why = { why: expect.stringMatching(/record of the service can't be read/), fix: 'sudo tdsrv update && sudo tdsrv service restart' }
    expect(startCannot(dir, dir, programFiles(dir), '')).toEqual(why)
    expect(updateReport(dir, dir, true)).toMatchObject({ ok: false, text: expect.stringContaining(why.fix) })
  })
})

describe('the one-time commands in the README', () => {
  const readme = readFileSync(join(import.meta.dir, '../../../README.md'), 'utf8')
  const check = readme.match(/^BUN_BE_BUN=1 tdsrv -e '\n.*?(?= &&\nchmod)/ms)?.[0] ?? ''
  it.each([
    ['take a signed newer version', {}, true],
    ['refuse a changed program', { served: 'x' }, false],
    ['refuse another signature', { signedWith: generateKeyPairSync('ed25519').privateKey }, false],
    ['refuse an empty signature', { assets: (a) => (a['SHA256SUMS.sig'] = '') }, false],
    ['refuse a list without its version', { assets: (a) => (a.SHA256SUMS = String(a.SHA256SUMS).replace(/^#.*\n/, '')) }, false],
    ['refuse an old signed release', { signedAs: '1.0.0' }, false]
  ] as [string, Partial<(typeof gh.releases)[0]>, boolean][])('%s', (_, r, good) => {
    expect(check).toContain(RELEASE_KEY)
    const dir = folder()
    for (const [name, data] of Object.entries(gh.assets({ version: '2.0.0', ...r }))) writeFileSync(join(dir, name), data)
    // The installed tdsrv: a program made by Bun, as this one is.
    const bin = folder()
    writeFileSync(join(bin, 'tdsrv'), `#!/bin/sh\nif [ "$1" = --version ]; then echo 1.0.0; else exec "${process.execPath}" "$@"; fi\n`, { mode: 0o755 })
    const p = Bun.spawnSync(['sh', '-c', `f=${ASSET}\n${check.replace(RELEASE_KEY, gh.key)}`], { cwd: dir, env: { PATH: `${bin}:/usr/bin:/bin` } })
    expect(p.exitCode === 0).toBe(good)
    expect(p.stdout.toString() + p.stderr.toString()).toMatch(good ? /^Signed by the project: version 2\.0\.0\n$/ : /Nothing was changed|rror/)
  })
})

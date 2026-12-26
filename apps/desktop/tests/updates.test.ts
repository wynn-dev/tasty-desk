import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { type AddressInfo } from 'node:net'
import { dirname } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { UpdaterDeps } from '../src/main/updates'
import { updateWords, type UpdateFail, type UpdateState } from '../src/shared/update'

const app = { isPackaged: false, getAppPath: () => '/nowhere' }
vi.mock('electron', () => ({ app, autoUpdater: {}, net: {} }))
const { newestServer, pickRelease, UpdateError, Updater, updateSource } = await import('../src/main/updates')

// A release page of its own, signed with a key made here.
const { publicKey, privateKey } = generateKeyPairSync('ed25519')
const KEY = publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
const files = new Map<string, Buffer | number>()
const asked: { url: string; headers: Record<string, unknown> }[] = []
let server: Server
let base = ''
beforeAll(async () => {
  server = createServer((q, r) => {
    asked.push({ url: q.url!, headers: q.headers })
    const f = files.get(q.url!) ?? 404
    if (typeof f === 'number') r.writeHead(f).end()
    else r.end(f)
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterAll(() => void server.close())

interface Made {
  draft?: boolean
  prerelease?: boolean
  tag?: string
  /** file name → what is in it */
  zips?: Record<string, string>
  /** what the list was made of, if not of the files themselves */
  listed?: Record<string, string>
  signature?: (list: Buffer) => Buffer | null
}
const zipName = (version: string, arch = 'arm64') => `Tasty-Desk-${version}-${arch}.zip`
const signed = (list: Buffer) => Buffer.from(`${sign(null, list, privateKey).toString('base64')}\n`)

function release(version: string, m: Made = {}) {
  const tag = m.tag ?? `v${version}`
  const zips = m.zips ?? { [zipName(version)]: `app ${version}`, [zipName(version, 'x64')]: `intel ${version}` }
  const list = Buffer.from(`# Tasty Desk ${version}\n${Object.entries({ [`tdsrv-${version}-linux-x64`]: 'server', ...(m.listed ?? zips) }).map(([n, text]) => `${createHash('sha256').update(text).digest('hex')}  ${n}\n`).join('')}`)
  const sig = (m.signature ?? signed)(list)
  const all: [string, Buffer][] = [...Object.entries(zips).map(([n, t]): [string, Buffer] => [n, Buffer.from(t)]), ['SHA256SUMS', list]]
  if (sig) all.push(['SHA256SUMS.sig', sig])
  const assets = all.map(([name, bytes]) => {
    files.set(`/${tag}/${name}`, bytes)
    return { name, state: 'uploaded', size: bytes.length, browser_download_url: `${base}/${tag}/${name}` }
  })
  return { tag_name: tag, draft: m.draft ?? false, prerelease: m.prerelease ?? false, assets }
}
const offer = (...releases: unknown[]) => files.set('/releases', Buffer.from(JSON.stringify(releases)))

describe('which release counts', () => {
  const pick = (current: string, ...r: unknown[]) => pickRelease(r, current, 'arm64')?.version

  it('takes the highest finished version above the running one, in any order', () => {
    expect(pick('0.2.6', release('0.2.7'), release('0.3.0'), release('0.2.9'))).toBe('0.3.0')
    expect(pick('0.2.9', release('0.2.10'))).toBe('0.2.10')
    expect(pick('0.10.0', release('0.9.9'), release('0.10.0'))).toBeUndefined()
  })

  it('never takes a draft, a pre-release, edge, or a version with more to its name', () => {
    expect(pick('0.2.6', release('0.2.7', { draft: true }))).toBeUndefined()
    expect(pick('0.2.6', release('0.2.7', { prerelease: true }))).toBeUndefined()
    expect(pick('0.2.6', release('0.2.7', { tag: 'edge', prerelease: true }), release('0.2.7', { tag: 'edge' }))).toBeUndefined()
    expect(pick('0.2.6', release('0.2.7-rc.1'), release('0.2.7', { tag: 'v0.2.7-rc.1' }), release('0.2.7', { tag: 'v0.2.7.1' }))).toBeUndefined()
  })

  it('goes past one without this Mac’s file, such as a server-only release', () => {
    const serverOnly = release('0.2.8', { zips: {} })
    expect(pick('0.2.6', serverOnly)).toBeUndefined()
    expect(pick('0.2.6', serverOnly, release('0.2.7'))).toBe('0.2.7')
    expect(pick('0.2.6', release('0.2.7', { zips: { [zipName('0.2.7', 'x64')]: 'intel' } }))).toBeUndefined()
    const uploading = release('0.2.7')
    uploading.assets[0].state = 'starter'
    expect(pick('0.2.6', uploading)).toBeUndefined()
    // published in steps: the list or its signature is not there yet
    expect(pick('0.2.6', release('0.2.7'), release('0.2.8', { signature: () => null }))).toBe('0.2.7')
  })

  it('knows the newest finished server, for one that cannot look itself', () => {
    const with_ = (tag: string, more = {}) => ({ tag_name: tag, draft: false, prerelease: false, assets: [{ name: `tdsrv-${tag.slice(1)}-linux-x64` }], ...more })
    expect(newestServer([with_('v0.2.8'), with_('v0.2.10'), with_('v0.2.11', { prerelease: true }), with_('v0.2.12', { draft: true }), with_('edge'), { ...with_('v0.2.13'), assets: [] }])).toBe('0.2.10')
    expect(newestServer([])).toBeUndefined()
  })

  it('says so when the answer is no list', () => {
    expect(() => pickRelease({ message: 'rate limit' }, '0.2.6', 'arm64')).toThrow(UpdateError)
  })
})

describe('the updater', () => {
  let staged: { version: string; text: string; dir: string }[]
  let states: UpdateState[]
  let blocked: UpdateFail | undefined
  let stageFails: Error | undefined
  const make = (over: { version?: string; auto?: boolean; kept?: string; source?: null; fetch?: UpdaterDeps['fetch'] } = {}) =>
    new Updater({
      version: over.version ?? '0.2.6',
      arch: 'arm64',
      source: over.source === null ? undefined : { releases: `${base}/releases`, key: KEY },
      auto: over.auto ?? true,
      kept: over.kept,
      changed: (s) => states.push(s),
      fetch: over.fetch ?? ((url, init) => fetch(url, init)),
      obstacle: () => blocked,
      stage: async (zip, version) => {
        if (stageFails) throw stageFails
        staged.push({ version, text: readFileSync(zip, 'utf8'), dir: dirname(zip) })
      }
    })
  const downloads = () => asked.filter((a) => a.url.endsWith('.zip')).length
  beforeEach(() => {
    files.clear()
    asked.length = 0
    staged = []
    states = []
    blocked = stageFails = undefined
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  it('downloads the newer version once, hands over exactly the checked file and leaves nothing behind', async () => {
    offer(release('0.2.7'))
    const u = make()
    await u.check()
    expect(states.map((s) => s.step)).toEqual(['checking', 'downloading', 'ready'])
    expect(u.state).toMatchObject({ version: '0.2.6', next: '0.2.7' })
    expect(staged).toMatchObject([{ version: '0.2.7', text: 'app 0.2.7' }])
    expect(existsSync(staged[0].dir)).toBe(false)
    expect(downloads()).toBe(1)
    // one that is ready stays the one
    offer(release('0.2.8'))
    await u.check(true)
    expect(u.state.next).toBe('0.2.7')
    expect(staged).toHaveLength(1)
  })

  it('tells GitHub nothing about the user', async () => {
    offer(release('0.2.7'))
    await make().check()
    expect(asked).toHaveLength(4)
    for (const { url, headers } of asked) {
      expect(url).not.toContain('?')
      expect(headers['user-agent']).toBe('Tasty-Desk')
      expect(headers['accept-language']).toBe('en')
      expect(headers).not.toHaveProperty('cookie')
      expect(headers).not.toHaveProperty('authorization')
      expect(headers).not.toHaveProperty('referer')
    }
  })

  const REFUSED: [string, () => unknown][] = [
    ['an older build under a newer name', () => release('0.2.7', { zips: { [zipName('0.2.7')]: 'app 0.2.5' }, listed: { [zipName('0.2.5')]: 'app 0.2.5' } })],
    ['the signed list of an older release', () => release('0.2.7', { listed: { [zipName('0.2.5')]: 'app 0.2.5' } })],
    ['changed bytes', () => release('0.2.7', { zips: { [zipName('0.2.7')]: 'something else' }, listed: { [zipName('0.2.7')]: 'app 0.2.7' } })],
    ['an empty signature', () => release('0.2.7', { signature: () => Buffer.from('\n') })],
    ['a signature by another key', () => release('0.2.7', { signature: (l) => Buffer.from(sign(null, l, generateKeyPairSync('ed25519').privateKey).toString('base64')) })],
    ['a signature of another list', () => release('0.2.7', { signature: (l) => signed(Buffer.concat([l, Buffer.from('\n')])) })]
  ]
  it.each(REFUSED)('refuses %s, and says so plainly', async (_what, made) => {
    offer(made())
    const u = make()
    await u.check(true)
    expect(staged).toEqual([])
    expect(u.state).toMatchObject({ step: 'failed', fail: 'refused', next: undefined })
    expect(updateWords(u.state).join(' ')).toMatch(/^The new version was refused\. .*Nothing was installed\./)
  })

  it('downloads a refused one again only when asked', async () => {
    offer(REFUSED[2][1]())
    const u = make()
    await u.check()
    await u.check()
    expect(downloads()).toBe(1)
    expect(u.state).toMatchObject({ step: 'failed', fail: 'refused' })
    await u.check(true)
    expect(downloads()).toBe(2)
  })

  it('takes nothing that is not signed, and takes it once it is', async () => {
    offer(release('0.2.7', { signature: () => null }))
    const u = make()
    await u.check()
    expect(u.state.step).toBe('current')
    expect(downloads()).toBe(0)
    offer(release('0.2.7'))
    await u.check()
    expect(u.state).toMatchObject({ step: 'ready', next: '0.2.7' })
  })

  it('does not call a signature refused that could not be fetched', async () => {
    offer(release('0.2.7'))
    files.set('/v0.2.7/SHA256SUMS.sig', 503)
    const u = make()
    await u.check()
    expect(u.state).toMatchObject({ step: 'failed', fail: 'github', detail: 'error 503' })
  })

  it('is up to date when there is nothing higher', async () => {
    offer(release('0.2.6'), release('0.2.5'), release('0.3.0', { zips: {} }))
    const u = make()
    await u.check(true)
    expect(u.state.step).toBe('current')
    expect(staged).toEqual([])
  })

  it('says what kept it from updating, before anything is downloaded', async () => {
    offer(release('0.2.7'))
    for (const why of ['space', 'place', 'rights'] as const) {
      blocked = why
      const u = make()
      await u.check(true)
      expect(u.state).toMatchObject({ step: 'failed', fail: why, next: '0.2.7' })
    }
    expect(downloads()).toBe(0)
  })

  it('tells offline, a broken GitHub and a failing macOS apart', async () => {
    files.set('/releases', 503)
    const u = make()
    await u.check(true)
    expect(u.state).toMatchObject({ fail: 'github', detail: 'error 503' })
    files.set('/releases', Buffer.from('<html>'))
    await u.check(true)
    expect(u.state).toMatchObject({ fail: 'github', detail: 'unreadable answer' })
    offer(release('0.2.7'))
    stageFails = new UpdateError('install', 'no such file')
    await u.check(true)
    expect(u.state).toMatchObject({ fail: 'install', detail: 'no such file' })
    stageFails = undefined
    await u.check(true)
    expect(u.state).toMatchObject({ step: 'ready', fail: undefined, detail: undefined })

    const off = make({ fetch: () => Promise.reject(new TypeError('fetch failed')) })
    await off.check()
    expect(off.state).toMatchObject({ step: 'failed', fail: 'offline' })
  })

  describe('by itself', () => {
    const MIN = 60_000
    let looks: number
    /** started, with a GitHub that answers at once */
    const start = (answer: () => Promise<Response>, over: Parameters<typeof make>[0] = {}) => {
      vi.useFakeTimers()
      looks = 0
      const u = make({ ...over, fetch: () => (looks++, answer()) })
      u.start()
      return u
    }
    const nothingNew = async () => new Response('[]')
    afterEach(() => void vi.useRealTimers())

    it('looks shortly after the start, then every four hours, and soon again when it was offline', async () => {
      start(nothingNew)
      await vi.advanceTimersByTimeAsync(14_000)
      expect(looks).toBe(0)
      await vi.advanceTimersByTimeAsync(2_000)
      expect(looks).toBe(1)
      await vi.advanceTimersByTimeAsync(3.9 * 60 * MIN)
      expect(looks).toBe(1)
      await vi.advanceTimersByTimeAsync(30 * MIN)
      expect(looks).toBe(2)

      start(() => Promise.reject(new TypeError('fetch failed')))
      await vi.advanceTimersByTimeAsync(61 * MIN)
      expect(looks).toBeGreaterThanOrEqual(3)
    })

    it('leaves on show that a restart did not bring the new version, until asked or hours later', async () => {
      const u = start(nothingNew, { kept: '0.2.7' })
      await vi.advanceTimersByTimeAsync(60 * MIN)
      expect(looks).toBe(0)
      expect(u.state).toMatchObject({ step: 'failed', fail: 'kept', next: '0.2.7' })
      await u.check(true)
      expect(u.state.step).toBe('current')
    })

    it('does not look when that is turned off; asking still works', async () => {
      const u = start(nothingNew, { auto: false })
      await vi.advanceTimersByTimeAsync(24 * 60 * MIN)
      expect(looks).toBe(0)
      await u.check(true)
      expect(u.state).toMatchObject({ auto: false, step: 'current' })
      u.setAuto(true)
      await vi.advanceTimersByTimeAsync(5 * 60 * MIN)
      expect(looks).toBe(2)
    })

    it('does not install what it found by itself once it is turned off', async () => {
      offer(release('0.2.7'))
      const u = make()
      const run = u.check()
      u.setAuto(false)
      await run
      expect(staged).toEqual([])
      expect(u.state.step).toBe('idle')
    })

    it('only looks, and downloads nothing, when that is turned off and nobody asked', async () => {
      offer(release('0.2.7'))
      const u = make({ auto: false })
      await u.check()
      expect(u.state).toMatchObject({ step: 'idle', next: '0.2.7' })
      expect(asked.map((a) => a.url)).toEqual(['/releases'])
      await u.check(true)
      expect(u.state.step).toBe('ready')
    })

    it('never looks in a build that was not released', async () => {
      const u = start(nothingNew, { source: null })
      await vi.advanceTimersByTimeAsync(24 * 60 * MIN)
      await u.check(true)
      expect(u.state.step).toBe('never')
      expect(looks).toBe(0)
    })
  })
})

it('has nowhere to look unless the release script wrote it into the app', () => {
  expect(updateSource()).toBeUndefined()
})

it('has plain words for every state', () => {
  const say = (s: Partial<UpdateState>) => updateWords({ version: '0.2.6', auto: true, step: 'idle', ...s }).join(' ').trim()
  expect(say({ step: 'never' })).toBe('A development build. It does not look for updates.')
  expect(say({ step: 'idle' })).toBe('Not looked for a newer version yet.')
  expect(say({ step: 'idle', next: '0.2.7' })).toBe('Available. Not downloaded yet.')
  expect(say({ step: 'checking' })).toBe('Looking for a newer version…')
  expect(say({ step: 'current' })).toBe('Up to date.')
  expect(say({ step: 'downloading', next: '0.2.7' })).toBe('Downloading… You can go on working.')
  expect(say({ step: 'ready', next: '0.2.7' })).toBe('Ready. It is installed when you quit Tasty Desk, or now.')
  expect(say({ step: 'failed', fail: 'offline' })).toBe('GitHub could not be reached. Check your internet connection, then try again.')
  expect(say({ step: 'failed', fail: 'github', detail: 'error 503' })).toBe('GitHub did not answer as expected. Try again later. The version you have goes on working. (error 503)')
  expect(say({ step: 'failed', fail: 'space' })).toMatch(/^Not enough free disk space\. Free up about 1 GB/)
  expect(say({ step: 'failed', fail: 'place' })).toMatch(/drag Tasty Desk to the Applications folder/)
  expect(say({ step: 'failed', fail: 'rights' })).toMatch(/^Your Mac account may not replace Tasty Desk\./)
  expect(say({ step: 'failed', fail: 'kept', next: '0.2.7' })).toMatch(/^macOS did not install the new version\. The old one runs.* Try again, or install the new version by hand/)
  expect(say({ step: 'failed', fail: 'install' })).toMatch(/by hand from its release page/)
})

import { createHash, createPublicKey, verify } from 'node:crypto'
import { accessSync, constants, createReadStream, createWriteStream, readFileSync, statfsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { pathToFileURL } from 'node:url'
import { app, autoUpdater, net } from 'electron'
import { isNewer, type UpdateFail, type UpdateState } from '@shared/update'
import { testHooksEnabled } from './lock'

/**
 * The app's own updates, from the project's GitHub releases. A new version is
 * used only if the signed list of its release (SHA256SUMS and its .sig) names
 * this very file, with its version in the name. macOS's updater (Squirrel)
 * then gets exactly that file, and installs it only if Apple's signature is
 * of the same team as this app's.
 */

const FIRST_CHECK_MS = 15_000
const LOOK_EVERY_MS = 15 * 60_000
const CHECK_EVERY_MS = 4 * 3600_000
const LIST_TIMEOUT_MS = 60_000
const ZIP_TIMEOUT_MS = 45 * 60_000

export class UpdateError extends Error {
  constructor(
    readonly fail: UpdateFail,
    readonly detail?: string
  ) {
    super(detail ?? fail)
  }
}

/** Where releases are listed, and the public key (SPKI, base64) their lists are signed with. */
export interface UpdateSource {
  releases: string
  key: string
}

/** Only release-mac.sh writes it into the app: development, CI and `edge` builds have none, and never look. */
export function updateSource(): UpdateSource | undefined {
  if (testHooksEnabled()) return process.env.TASTY_DESK_TEST_UPDATES ? JSON.parse(process.env.TASTY_DESK_TEST_UPDATES) : undefined
  if (!app.isPackaged || process.platform !== 'darwin') return undefined
  return JSON.parse(readFileSync(join(import.meta.dirname, '../../package.json'), 'utf8')).updates
}

export interface Release {
  version: string
  /** the ZIP's name, as the signed list has it */
  name: string
  zip: string
  size: number
  list: string
  signature: string
}

/** The finished ones: no draft, no pre-release, no `edge`. */
function finished(releases: unknown) {
  if (!Array.isArray(releases)) throw new UpdateError('github', 'no list of releases')
  return releases.filter((r) => r?.draft === false && r.prerelease === false && /^v\d/.test(r.tag_name)).map((r) => ({ version: r.tag_name.slice(1) as string, r }))
}

/** The highest finished release that has a server. */
export const newestServer = (releases: unknown): string | undefined =>
  finished(releases).filter(({ r }) => r.assets?.some((a: { name?: string }) => a.name?.startsWith('tdsrv-'))).reduce<string | undefined>((best, { version }) => (isNewer(version, best ?? '0.0.0') ? version : best), undefined)

/** The highest finished release above `current` that has a Mac app for `arch`. One without (server only), or without its signed list, is nothing new. */
export function pickRelease(releases: unknown, current: string, arch: string): Release | undefined {
  let best: Release | undefined
  for (const { version, r } of finished(releases)) {
    if (!isNewer(version, best?.version ?? current)) continue
    const name = `Tasty-Desk-${version}-${arch}.zip`
    const asset = (n: string) => r.assets?.find((a: { name?: string; state?: string }) => a.name === n && a.state === 'uploaded')
    const [zip, list, signature] = [asset(name), asset('SHA256SUMS'), asset('SHA256SUMS.sig')]
    // one of them missing: not all of it is published yet
    if (zip && list && signature) best = { version, name, zip: zip.browser_download_url, size: zip.size, list: list.browser_download_url, signature: signature.browser_download_url }
  }
  return best
}

/** The SHA-256 the signed list has for `name`. The signature is base64 text. */
export function listedHash(list: Buffer, signature: Buffer, name: string, key: string): string {
  if (!verify(null, list, createPublicKey({ key: Buffer.from(key, 'base64'), format: 'der', type: 'spki' }), Buffer.from(signature.toString('latin1'), 'base64'))) throw new UpdateError('refused', 'wrong signature')
  const lines = list.toString('utf8').split('\n').map((l) => /^([0-9a-f]{64})  (.+)$/.exec(l))
  const hash = lines.find((l) => l?.[2] === name)?.[1]
  if (!hash) throw new UpdateError('refused', `${name} is not in the signed list`)
  return hash
}

/** What keeps the app from replacing itself. Asked first: Squirrel would open a password prompt, and find out at the end that the disk is full. */
function obstacle(size: number): UpdateFail | undefined {
  const bundle = join(dirname(app.getPath('exe')), '../..')
  try {
    for (const path of [bundle, dirname(bundle)]) accessSync(path, constants.W_OK)
  } catch {
    // on a disk image, or where macOS runs a download from: read-only
    return app.isInApplicationsFolder() ? 'rights' : 'place'
  }
  const { bavail, bsize } = statfsSync(tmpdir())
  // the ZIP, Squirrel's copy of it, and the app unpacked
  return bavail * bsize < size * 6 ? 'space' : undefined
}

/** Hands the ZIP to Squirrel, which unpacks it, checks Apple's signature against this app's and installs it once the app has quit. */
async function stage(zip: string, version: string): Promise<void> {
  const feed = join(dirname(zip), 'feed.json')
  await writeFile(feed, JSON.stringify({ url: pathToFileURL(zip).href, name: version }))
  autoUpdater.setFeedURL({ url: pathToFileURL(feed).href })
  await new Promise<void>((resolve, reject) => {
    const done = () => (settle(), resolve())
    const failed = (e: Error & { domain?: string }) => {
      settle()
      // the system's own words name a path of ours: for the log
      console.warn(`[update] ${e.message}`)
      reject(/CodeSignature/.test(e.domain ?? '') ? new UpdateError('refused', 'macOS does not accept its signature') : new UpdateError('install', e.message))
    }
    const settle = () => (autoUpdater.off('update-downloaded', done), autoUpdater.off('error', failed))
    autoUpdater.on('update-downloaded', done)
    autoUpdater.on('error', failed)
    autoUpdater.checkForUpdates()
  })
}

export interface UpdaterDeps {
  version: string
  arch: string
  source: UpdateSource | undefined
  auto: boolean
  /** the version that a restart was to bring, and did not */
  kept?: string
  changed(state: UpdateState): void
  fetch(url: string, init: RequestInit): Promise<Response>
  obstacle(size: number): UpdateFail | undefined
  stage(zip: string, version: string): Promise<void>
}

export const systemUpdates = (): Pick<UpdaterDeps, 'fetch' | 'obstacle' | 'stage'> => ({ fetch: (url, init) => net.fetch(url, init), obstacle, stage })

export class Updater {
  state: UpdateState
  private busy: Promise<void> | null = null
  /** the owner asked during this check */
  private asked = false
  private nextAt = 0
  /** versions whose file was refused: not downloaded again until asked */
  private refused = new Set<string>()

  constructor(private d: UpdaterDeps) {
    this.state = { version: d.version, auto: d.auto, step: d.source ? 'idle' : 'never' }
    if (!d.source || !d.kept) return
    this.state = { ...this.state, step: 'failed', fail: 'kept', next: d.kept }
    // what is said of it stays for now
    this.nextAt = Date.now() + CHECK_EVERY_MS
  }

  start() {
    if (!this.d.source) return
    setTimeout(() => this.look(), FIRST_CHECK_MS).unref()
    // often, as timers stand still while the Mac sleeps
    setInterval(() => this.look(), LOOK_EVERY_MS).unref()
  }

  setAuto(auto: boolean) {
    this.set({ auto })
  }

  private look() {
    if (this.state.auto && Date.now() >= this.nextAt) void this.check()
  }

  /** Turned off and not asked, it only looks. Never rejects: what came of it is in the state. One that is ready stays the one: a newer still is found after the restart. */
  async check(asked = false): Promise<void> {
    if (!this.d.source || this.state.step === 'ready') return
    this.asked ||= asked
    await (this.busy ??= this.run(this.d.source).finally(() => {
      this.busy = null
      this.asked = false
    }))
  }

  private set(patch: Partial<UpdateState>) {
    this.state = { ...this.state, ...patch }
    this.d.changed(this.state)
  }

  private async run({ releases, key }: UpdateSource) {
    this.nextAt = Date.now() + CHECK_EVERY_MS
    let dir: string | undefined
    let found: Release | undefined
    try {
      this.set({ step: 'checking', next: undefined, fail: undefined, detail: undefined })
      const list = await this.get(releases, LIST_TIMEOUT_MS, (r) => r.json())
      found = pickRelease(list, this.d.version, this.d.arch)
      this.state = { ...this.state, server: newestServer(list) }
      if (!found) return this.set({ step: 'current' })
      if (!this.state.auto && !this.asked) return this.set({ step: 'idle', next: found.version })
      if (!this.asked && this.refused.has(found.version)) throw new UpdateError('refused')
      const why = this.d.obstacle(found.size)
      if (why) throw new UpdateError(why)
      const read = async (r: Response) => Buffer.from(await r.arrayBuffer())
      const hash = listedHash(await this.get(found.list, LIST_TIMEOUT_MS, read), await this.get(found.signature, LIST_TIMEOUT_MS, read), found.name, key)

      this.set({ step: 'downloading', next: found.version })
      dir = await mkdtemp(join(tmpdir(), 'tasty-desk-update-'))
      const zip = join(dir, found.name)
      await this.get(found.zip, ZIP_TIMEOUT_MS, (r) => pipeline(Readable.fromWeb(r.body as never), createWriteStream(zip, { flags: 'wx', mode: 0o600 })))
      const got = createHash('sha256')
      await pipeline(createReadStream(zip), got)
      if (got.digest('hex') !== hash) throw new UpdateError('refused', 'changed file')
      // turned off meanwhile
      if (!this.state.auto && !this.asked) return this.set({ step: 'idle', next: found.version })
      await this.d.stage(zip, found.version)
      this.set({ step: 'ready' })
    } catch (e) {
      const { fail, detail } = e instanceof UpdateError ? e : new UpdateError((e as NodeJS.ErrnoException).code === 'ENOSPC' ? 'space' : 'install', (e as Error).message)
      if (fail === 'refused' && found) this.refused.add(found.version)
      if (fail === 'offline') this.nextAt = Date.now() + LOOK_EVERY_MS
      console.warn(`[update] ${fail}: ${detail ?? ''}`)
      this.set({ step: 'failed', next: fail === 'refused' ? undefined : found?.version, fail, detail })
    } finally {
      if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  }

  /** Says nothing about the user: no cookies, and the same name and language from every Mac. */
  private async get<T>(url: string, timeout: number, read: (r: Response) => Promise<T>): Promise<T> {
    let answer: Response | undefined
    try {
      answer = await this.d.fetch(url, { credentials: 'omit', cache: 'no-store', headers: { 'User-Agent': 'Tasty-Desk', 'Accept-Language': 'en' }, signal: AbortSignal.timeout(timeout) })
      if (answer.ok) return await read(answer)
    } catch (e) {
      if (e instanceof SyntaxError) throw new UpdateError('github', 'unreadable answer')
      // the disk, not the network
      if ((e as NodeJS.ErrnoException).syscall) throw e
      throw new UpdateError('offline')
    }
    throw new UpdateError('github', `error ${answer.status}`)
  }
}

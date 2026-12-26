import { createHash, createPublicKey, verify } from 'node:crypto'
import { createReadStream, statfsSync } from 'node:fs'
import { open, rm } from 'node:fs/promises'
import { dirname } from 'node:path'

// Which release to install, and the proof that it is ours. Nothing here
// changes what is installed: the caller gets a checked file, or an error that
// says in words what is wrong.

/** Says why a release is not installed. `fix`: what to do about it. */
export class UpdateError extends Error {
  constructor(
    message: string,
    readonly fix?: string
  ) {
    super(message)
  }
}

/** A failure on the way to GitHub: nothing is known to be wrong with the release. */
export class NetworkError extends UpdateError {}

const NOTHING_TO_DO = 'Nothing to do: nothing was installed, and the server looks again by itself.'

const parts = (v: string) => v.split('.').map(Number)
/** `a` is a higher version than `b` (both x.y.z). */
export function isHigher(a: string, b: string): boolean {
  const [x, y] = [parts(a), parts(b)]
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i]
  return false
}

export interface Asset {
  name: string
  url: string
  size: number
}

export interface Release {
  version: string
  binary: Asset
  sums: Asset
  signature: Asset
}

/** The name of this computer's program in a release, or undefined where none is built. */
export function assetName(platform: string = process.platform, arch: string = process.arch): string | undefined {
  return ['linux-x64', 'linux-arm64', 'darwin-arm64'].includes(`${platform}-${arch}`) ? `tdsrv-${platform}-${arch}` : undefined
}

/**
 * The newest finished release above `running` that has a program for this
 * computer. Drafts, pre-releases and tags that are not vX.Y.Z (`edge`) are not
 * looked at. Some releases have no server; those are passed over.
 */
export function newestRelease(list: unknown, name: string, running: string): Release | null {
  if (!Array.isArray(list)) throw new NetworkError('GitHub did not answer with a list of releases.', NOTHING_TO_DO)
  let best: { version: string; assets: Asset[] } | undefined
  for (const r of list) {
    if (r?.draft !== false || r.prerelease !== false || typeof r.tag_name !== 'string' || !/^v\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(r.tag_name)) continue
    const version = r.tag_name.slice(1)
    if (!isHigher(version, best?.version ?? running)) continue
    const assets: Asset[] = (Array.isArray(r.assets) ? r.assets : []).map((a: any) => ({ name: String(a?.name), url: String(a?.browser_download_url), size: Number(a?.size) }))
    if (assets.some((a) => a.name === name)) best = { version, assets }
  }
  if (!best) return null
  const get = (n: string) => best.assets.find((a) => a.name === n)
  const [binary, sums, signature] = [get(name)!, get('SHA256SUMS'), get('SHA256SUMS.sig')]
  if (!sums || !signature) throw new UpdateError(`Version ${best.version} is not signed, so it is not installed.`, NOTHING_TO_DO)
  return { version: best.version, binary, sums, signature }
}

/**
 * The checksum of `name` from a release's SHA256SUMS. The signature comes
 * first: nothing in the file is believed before. The signed text names its
 * version in the first line, so an old release can't be passed off as a new one.
 */
export function signedChecksum(sums: Uint8Array, signature: string, key: string, version: string, name: string): string {
  const no = (why: string) => new UpdateError(`${why} Version ${version} is not installed.`, NOTHING_TO_DO)
  const sig = Buffer.from(signature.trim(), 'base64')
  let good = false
  try {
    good = sig.length === 64 && verify(null, sums, createPublicKey({ key: Buffer.from(key, 'base64'), format: 'der', type: 'spki' }), sig)
  } catch {
    /* no signature of ours */
  }
  if (!good) throw no('The signature of the release is not valid.')
  const lines = new TextDecoder().decode(sums).split('\n')
  if (lines[0] !== versionLine(version)) throw no(`The release was signed for another version (${JSON.stringify(lines[0].slice(0, 60))}).`)
  const found = lines.map((l) => /^([0-9a-f]{64}) [ *](.+)$/.exec(l)).filter((m) => m?.[2] === name)
  if (found.length !== 1) throw no(`The signed list has no checksum for ${name}.`)
  return found[0]![1]
}

/** The first line of a signed SHA256SUMS. `sha256sum -c` and `shasum -c` skip it. */
export const versionLine = (version: string) => `# Tasty Desk ${version}`

// ------------------------------------------------------------ network

/** Says who asks, and nothing about the computer or its owner. */
const HEADERS = { 'user-agent': 'tdsrv' }

async function get(url: string, signal: AbortSignal, headers: Record<string, string> = {}): Promise<Response> {
  let res: Response
  try {
    res = await fetch(url, { headers: { ...HEADERS, ...headers }, signal })
  } catch (e) {
    throw new NetworkError(`Could not reach GitHub: ${(e as Error).message}.`, NOTHING_TO_DO)
  }
  if (res.ok) return res
  void res.body?.cancel().catch(() => {})
  throw new NetworkError(`GitHub answered HTTP ${res.status}.`, NOTHING_TO_DO)
}

/** A small file, or an error when it is larger than `max`. */
async function small(url: string, max: number, signal: AbortSignal, headers?: Record<string, string>): Promise<{ bytes: Uint8Array; date: number }> {
  const res = await get(url, signal, headers)
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for await (const c of res.body ?? []) {
      if ((size += c.length) > max) throw new UpdateError('GitHub answered with far more than expected.', NOTHING_TO_DO)
      chunks.push(c)
    }
  } catch (e) {
    throw e instanceof UpdateError ? e : new NetworkError(`The connection to GitHub broke: ${(e as Error).message}.`, NOTHING_TO_DO)
  }
  return { bytes: Buffer.concat(chunks), date: Date.parse(res.headers.get('date') ?? '') }
}

const within = (stop: AbortSignal | undefined, ms: number) => (stop ? AbortSignal.any([stop, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms))

export interface Found extends Release {
  /** from the signed list */
  sha256: string
}

/** Ask GitHub for the newest finished release. `clockOff`: how far this computer's clock is from GitHub's, in ms (NaN: it did not say). */
export async function findRelease(o: { api: string; key: string; running: string; name: string; stop?: AbortSignal }): Promise<{ release: Found | null; clockOff: number }> {
  const { bytes, date } = await small(o.api, 8_000_000, within(o.stop, 30_000), { accept: 'application/vnd.github+json' })
  const clockOff = Math.abs(Date.now() - date)
  let list: unknown
  try {
    list = JSON.parse(new TextDecoder().decode(bytes))
  } catch {
    /* said below */
  }
  const release = newestRelease(list, o.name, o.running)
  if (!release) return { release, clockOff }
  const [sums, sig] = await Promise.all([small(release.sums.url, 65_536, within(o.stop, 30_000)), small(release.signature.url, 1024, within(o.stop, 30_000))])
  return { release: { ...release, sha256: signedChecksum(sums.bytes, new TextDecoder().decode(sig.bytes), o.key, release.version, o.name) }, clockOff }
}

/** Larger than any program we ever built. */
const MAX_PROGRAM = 500_000_000
/** What stays free for the server's own work, orders first. */
const KEEP_FREE = 200_000_000
const MB = (n: number) => `${Math.ceil(n / 1_000_000)} MB`

/** Throws unless `need` more bytes fit in `dir` and leave the server room to work. */
export function needSpace(dir: string, need: number) {
  const s = statfsSync(dir)
  const free = s.bavail * s.bsize
  if (s.blocks && free < need + KEEP_FREE) throw new UpdateError(`The disk is too full to update: ${MB(free)} are free in ${dir}, and it takes ${MB(need + KEEP_FREE)}.`, `Free ${MB(need + KEEP_FREE - free)} there.`)
}

export async function sha256(path: string): Promise<string | undefined> {
  const h = createHash('sha256')
  try {
    for await (const c of createReadStream(path, { highWaterMark: 1 << 20 })) h.update(c as Buffer)
    return h.digest('hex')
  } catch {
    return undefined
  }
}

/**
 * Download the program of a release to `to` and check it: the signed checksum
 * first, and only then is it run, to say its version. On any error nothing is
 * left at `to`.
 */
export async function download(r: Found, to: string, o: { stop?: AbortSignal; stallMs?: number; progress?: (part: number) => void } = {}) {
  const slow = new AbortController()
  const stop = AbortSignal.any([slow.signal, within(o.stop, 45 * 60_000)])
  let timer: ReturnType<typeof setTimeout> | undefined
  const alive = () => {
    clearTimeout(timer)
    timer = setTimeout(() => slow.abort(new Error('nothing arrived for a minute')), o.stallMs ?? 60_000)
  }
  try {
    if (!(r.binary.size > 0 && r.binary.size <= MAX_PROGRAM)) throw new UpdateError(`GitHub names an impossible size for ${r.binary.name}.`, NOTHING_TO_DO)
    needSpace(dirname(to), r.binary.size)
    const f = await open(to, 'w', 0o700)
    try {
      alive()
      const res = await get(r.binary.url, stop)
      const h = createHash('sha256')
      let size = 0
      try {
        for await (const c of res.body ?? []) {
          alive()
          if ((size += c.length) > r.binary.size) break
          h.update(c)
          await f.writeFile(c)
          o.progress?.(size / r.binary.size)
        }
      } catch (e) {
        if ((e as { code?: string }).code === 'ENOSPC') throw new UpdateError(`The disk filled up while downloading to ${dirname(to)}.`, 'Free some space there.')
        const why = slow.signal.aborted ? slow.signal.reason : e
        throw new NetworkError(`The download broke off: ${(why as Error).message}.`, NOTHING_TO_DO)
      }
      if (h.digest('hex') !== r.sha256) throw new UpdateError(`The downloaded ${r.binary.name} is not the signed one (its checksum differs). Version ${r.version} is not installed.`, NOTHING_TO_DO)
      await f.sync()
    } finally {
      clearTimeout(timer)
      await f.close()
    }
    const says = await versionOf(to)
    if (says !== r.version) throw new UpdateError(`The program of version ${r.version} does not run here, or says it is another version (${JSON.stringify(says.slice(0, 200))}).`, NOTHING_TO_DO)
  } catch (e) {
    await rm(to, { force: true })
    throw e
  }
}

/** What a tdsrv program says its version is, or why it doesn't. */
export async function versionOf(program: string): Promise<string> {
  try {
    const p = Bun.spawn([program, '--version'], { env: {}, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', timeout: 20_000, killSignal: 'SIGKILL' })
    const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
    return p.exitCode === 0 ? out.trim() : err.trim() || `it ended with ${p.signalCode ?? p.exitCode}`
  } catch (e) {
    return (e as Error).message
  }
}

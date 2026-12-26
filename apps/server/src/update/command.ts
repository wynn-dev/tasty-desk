import { chmodSync, chownSync, existsSync, linkSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { readManifest, type ServiceManifest } from '../service'
import { RELEASE_KEY, RELEASES_API, VERSION } from '../version'
import { programDir, programFiles, writable, type ProgramFiles } from './files'
import { assetName, download, findRelease, isHigher, UpdateError, versionOf, type Found } from './release'
import { describeLast, describeState, readState } from './updater'

// `tdsrv update`, and what `tdsrv version` and `doctor` say about updates.

/** Run by Bun from the source code, not a built program. */
export const fromSource = () => /(^|\/)bun(-[a-z0-9]+)?$/.test(process.execPath)

const FROM_SOURCE = { why: 'This server runs from its source code.', fix: 'git pull, then start it again' }

const SYSTEM_FIX = 'sudo tdsrv update && sudo tdsrv service restart'

/** Root's record of a system-wide service may be closed to the service itself and to others. That stops nothing. */
const unreadable = (e: unknown) => ({ why: `The record of the service can't be read: ${(e as Error).message}.`, fix: (e as { code?: string }).code === 'EACCES' ? SYSTEM_FIX : undefined })

/** Why the service of this config can't update itself, and the exact next step; undefined when it can. */
export function serviceCannot(m: ServiceManifest | null, dataDir: string): { why: string; fix: string } | undefined {
  if (fromSource()) return FROM_SOURCE
  if (!m) return { why: 'No service is installed, so nothing updates by itself.', fix: 'tdsrv update' }
  if (m.scope === 'system') return { why: 'A system-wide service has no right to replace its own program.', fix: SYSTEM_FIX }
  if (!m.programDir) return { why: 'The service was installed by a version that could not update itself.', fix: 'tdsrv service install' }
  if (m.programDir !== programDir(dataDir)) return { why: 'The data folder was changed since the service was installed.', fix: 'tdsrv service install' }
  return undefined
}

/** The same for this very process, which `start` runs. */
export function startCannot(configDir: string, dataDir: string, files: ProgramFiles | undefined, launchdLabel: string): { why: string; fix?: string } | undefined {
  const asService = !!files || process.env.SYSTEMD_EXEC_PID === String(process.pid) || process.env.XPC_SERVICE_NAME === launchdLabel
  if (asService || fromSource())
    try {
      return serviceCannot(readManifest(configDir), dataDir)
    } catch (e) {
      return unreadable(e)
    }
  return { why: 'This server was started by hand, so it never restarts itself.', fix: 'tdsrv update, then start it again' }
}

/** For `version` and `doctor`: the last update, and what is next or in the way. */
export function updateReport(configDir: string, dataDir: string, automatic: boolean): { ok: boolean; text: string } {
  let m: ServiceManifest | null
  try {
    m = readManifest(configDir)
  } catch (e) {
    const { why, fix } = unreadable(e)
    return { ok: false, text: `${why}${fix ? ` To update: ${fix}` : ''}` }
  }
  const cannot = serviceCannot(m, dataDir)
  if (cannot) return { ok: !m || cannot === FROM_SOURCE, text: `${cannot.why} To update: ${cannot.fix}` }
  const { last, status } = readState(programFiles(programDir(dataDir)))
  const now = status && describeState({ ...status, automatic })
  const off = automatic || now?.includes('autoUpdate') ? '' : ' Automatic updates are off (autoUpdate in config.json); to install a new version: tdsrv update'
  return { ok: status?.canUpdate !== false && status?.state !== 'failed', text: `${describeLast(last)}${now ? `. Now: ${now}` : '.'}${off}` }
}

type Say = (line: string) => void

/** `tdsrv update --check` */
export async function checkOnly(say: Say) {
  const { release } = await newest()
  say(release ? `Version ${release.version} is out; this is ${VERSION}. To install it: tdsrv update` : `${VERSION} is the newest version.`)
}

async function newest() {
  if (fromSource()) throw new UpdateError(FROM_SOURCE.why, FROM_SOURCE.fix)
  const name = assetName()
  if (!name) throw new UpdateError('No server program is released for this kind of computer.')
  return findRelease({ api: RELEASES_API, key: RELEASE_KEY, running: VERSION, name })
}

/**
 * Asks the running service to update itself, and says what it does until it is
 * done: it alone knows whether an order is on its way, and it has the way back.
 */
export async function updateService(files: ProgramFiles, say: Say) {
  const before = readState(files).last
  writeFileSync(files.request, '', { mode: 0o600 })
  for (const end = performance.now() + 10_000; existsSync(files.request); await Bun.sleep(100))
    if (performance.now() > end) {
      rmSync(files.request, { force: true })
      throw new UpdateError('The service does not run or does not answer, so it can not update itself.', 'tdsrv service start, then tdsrv update again')
    }
  let said = ''
  let installing: number | undefined
  for (;; await Bun.sleep(300)) {
    const { status, last } = readState(files)
    if (last && last.at !== before?.at) {
      if (last.result === 'updated') return say(`Updated from version ${last.from} to ${last.to}. The service runs again.`)
      throw new UpdateError(`Version ${last.to} was not installed: ${last.reason ?? 'see tdsrv service logs'} Version ${last.from} runs again, with everything as it was before.`)
    }
    if (status) {
      if (!status.canUpdate) throw new UpdateError(status.cannot ?? 'The service can not update itself.', status.fix)
      if (status.state === 'failed' && !status.requested) throw new UpdateError(status.reason ?? 'The update failed.', status.fix)
      if (status.state === 'current' && !status.requested) return say(`${status.version} is the newest version.`)
      const line = describeState(status)
      if (line && line !== said) say(line[0].toUpperCase() + line.slice(1))
      said = line
      if (status.state === 'installing') installing ??= performance.now()
    }
    // The trial is over after 90 seconds, and the way back takes no longer.
    if (installing !== undefined && performance.now() - installing > 5 * 60_000) throw new UpdateError('The service has not come back within 5 minutes.', 'tdsrv service status, and tdsrv service logs')
  }
}

/** Without a service that can do it: replaces this very program, and leaves the restart to the user. */
export async function updateProgram(say: Say, after: string) {
  const { release } = await newest()
  if (!release) return say(`${VERSION} is the newest version.`)
  await replaceProgram(release, realpathSync(process.execPath), say, after)
}

export async function replaceProgram(release: Found, program: string, say: Say, after: string) {
  const dir = dirname(program)
  if (process.getuid?.() === 0 && existsSync(programFiles(dir).run)) throw new UpdateError(`${program} belongs to a user's service, which updates itself.`, 'tdsrv update, without sudo')
  if (!writable(dir)) throw new UpdateError(`Version ${release.version} is out, but you may not write in ${dir}, where tdsrv is.`, 'sudo tdsrv update')
  // Each run downloads to a file of its own; left there by one that was killed, it goes now.
  const part = (pid: number) => join(dir, `.${basename(program)}.${pid}.part`)
  for (const f of readdirSync(dir)) {
    const pid = Number(/^\.(.+)\.(\d+)\.part$/.exec(f)?.[2])
    if (pid && f === basename(part(pid)) && !alive(pid)) rmSync(join(dir, f), { force: true })
  }
  say(`Downloading version ${release.version}...`)
  const next = part(process.pid)
  await download(release, next)
  try {
    // Another update may have been faster.
    const there = await versionOf(program)
    if (/^\d+\.\d+\.\d+$/.test(there) && !isHigher(release.version, there)) return say(`Version ${there} was installed in the meantime.`)
    // Whoever could run the old one can run the new one: a service with an account of its own, for one.
    const { uid, gid, mode } = statSync(program)
    if (process.getuid?.() === 0) chownSync(next, uid, gid)
    chmodSync(next, mode & 0o7777)
    rmSync(`${program}.previous`, { force: true })
    linkSync(program, `${program}.previous`)
    renameSync(next, program)
  } finally {
    rmSync(next, { force: true })
  }
  say(`Updated from version ${VERSION} to ${release.version}. ${after} The version before is ${program}.previous.`)
}

function alive(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as { code?: string }).code === 'EPERM'
  }
}

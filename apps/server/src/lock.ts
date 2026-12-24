import { Database } from 'bun:sqlite'
import { chmodSync, existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { LOCK_FILE, RUNTIME_FILE } from './paths'

/**
 * The server of an earlier version that runs on this folder, if one does.
 * Those take no lock and leave only their runtime file, which a crash leaves
 * too, and its pid may be another program's by now: every server's command
 * line has `start` in it. When that can't be read, it counts as running.
 */
function unlockedServer(dataDir: string): { pid: number; url: string } | null {
  let rt: { pid: number; url: string; locks?: boolean }
  try {
    rt = JSON.parse(readFileSync(join(dataDir, RUNTIME_FILE), 'utf8'))
  } catch {
    return null
  }
  if (!rt || rt.locks || !Number.isInteger(rt.pid) || rt.pid <= 0 || rt.pid === process.pid) return null
  try {
    process.kill(rt.pid, 0)
  } catch (e) {
    if ((e as { code?: string }).code === 'ESRCH') return null
  }
  let args: string[]
  try {
    args =
      process.platform === 'linux'
        ? readFileSync(`/proc/${rt.pid}/cmdline`, 'utf8').split('\0')
        : Bun.spawnSync(['ps', '-ww', '-o', 'command=', '-p', String(rt.pid)]).stdout.toString().trim().split(/\s+/)
  } catch {
    return rt
  }
  return args.includes('start') ? rt : null
}

/** Throws when a server of an earlier version runs on this folder, naming it. */
export function refuseUnlockedServer(dataDir: string) {
  const old = unlockedServer(dataDir)
  if (!old) return
  throw new Error(
    `A server of an earlier version is already running on ${dataDir} (pid ${old.pid}, ${old.url}). Stop that one first (Ctrl-C where it runs, or: tdsrv service stop). (If pid ${old.pid} is another program, delete ${join(dataDir, RUNTIME_FILE)}.)`
  )
}

/**
 * Take the data folder for this server, or throw naming the server that has
 * it. Returns the release.
 *
 * The lock is a transaction held open on a small SQLite file of its own, so
 * the operating system drops it when the process ends, however it ends, and
 * the CLI still reads and writes the database. Never open the file any other
 * way in this process: closing it again would drop the lock.
 */
export function lockDataDir(dataDir: string): () => void {
  const path = join(dataDir, LOCK_FILE)
  const runtime = join(dataDir, RUNTIME_FILE)
  const fresh = !existsSync(path)
  const db = new Database(path, { create: true })
  try {
    if (fresh) chmodSync(path, 0o600)
    db.exec('PRAGMA busy_timeout = 1000')
    db.exec('PRAGMA journal_mode = MEMORY')
    db.exec('BEGIN EXCLUSIVE')
  } catch (e) {
    db.close()
    if (!String((e as { code?: string }).code).startsWith('SQLITE_BUSY')) throw new Error(`Cannot lock ${path}: ${(e as Error).message}`)
    let who = 'it is still starting'
    try {
      const rt = JSON.parse(readFileSync(runtime, 'utf8')) as { pid: number; url: string }
      who = `pid ${rt.pid}, ${rt.url}`
    } catch {
      /* not written yet */
    }
    throw new Error(`A server is already running on ${dataDir} (${who}). Only one can: stop that one first (Ctrl-C where it runs, or: tdsrv service stop).`)
  }
  try {
    refuseUnlockedServer(dataDir)
  } catch (e) {
    db.close()
    throw e
  }
  // Left by a run that crashed: from here on the file is about this server.
  rmSync(runtime, { force: true })
  return () => db.close()
}

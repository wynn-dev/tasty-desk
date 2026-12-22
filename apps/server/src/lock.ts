import { Database } from 'bun:sqlite'
import { chmodSync, existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { LOCK_FILE, RUNTIME_FILE } from './paths'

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
    throw new Error(`A server is already running on ${dataDir} (${who}). Only one can: stop that one first.`)
  }
  // Left by a run that crashed: from here on the file is about this server.
  rmSync(runtime, { force: true })
  return () => db.close()
}

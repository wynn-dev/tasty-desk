import { Database } from 'bun:sqlite'
import { spawnSync } from 'node:child_process'
import { accessSync, closeSync, constants, existsSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

// The folder a service runs its program from, and the steps that put a new
// version in place there or bring the old one back. Every step can be cut off
// by a crash or a power loss:
//
//  1. <database>.before-update   the database, copied when nobody writes to it
//  2. tdsrv.previous             the program that runs now
//  3. trial                      from now on, `tdsrv-service` knows that a new version is being tried
//  4. tdsrv.next -> tdsrv        the new version is in place; the server exits and is started again
//
// Cut off before 3, nothing has changed. Between 3 and 4 the old version
// starts, sees that the trial is not about it, and clears it. After 4 the new
// version has one start: it opens the database and answers its own health
// check while everybody else is refused, so no order can be sent, and nothing
// else be changed, before `trial` is gone. Only then does it open. Started
// again with `trial` still there (it crashed, hung for 90 seconds, or the
// power went), `tdsrv-service` puts 1 and 2 back. Once `trial` is gone the copy is never
// used again: orders sent since would be forgotten. A server started by hand
// refuses to start while `trial` is there.

// macOS shows people the name of the file a service starts, `run` here, in its notice and in Login Items.
const FILES = { program: 'tdsrv', previous: 'tdsrv.previous', next: 'tdsrv.next', run: 'tdsrv-service', state: 'update.json', request: 'update.request', trial: 'trial', started: 'trial.started', failed: 'trial.failed', error: 'trial.error' } as const
export type ProgramFiles = Record<keyof typeof FILES, string> & { dir: string }

export const programFiles = (dir: string): ProgramFiles => ({ dir, ...(Object.fromEntries(Object.entries(FILES).map(([k, v]) => [k, join(dir, v)])) as Record<keyof typeof FILES, string>) })

/** The folder of the service's program, in the data folder of the config. */
export const programDir = (dataDir: string) => join(dataDir, 'bin')

export const databaseCopy = (db: string) => `${db}.before-update`

/** Set by `tdsrv-service`: the folder this server can replace its own program in. */
export const SERVICE_DIR_ENV = 'TDSRV_SERVICE_DIR'
/** The exit code that asks the service manager for another start. */
export const EXIT_RESTART = 75
/** A new version that has not shown by then that it works is stopped. */
export const TRIAL_SECONDS = 90
/** A server that hangs is killed this long after it was told to stop. */
const STOP_SECONDS = 4

const sh = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`

/** What the service manager starts. It belongs to no version, so it also works when a new one doesn't start at all. */
export function runScript(dir: string): string {
  return `#!/bin/sh
# Starts the Tasty Desk server as a service. Written by \`tdsrv service install\`.
# After an update the new version has one start to show that it works, in which
# it lets nobody in. If it is started again before it did, the version and the
# database from before the update are put back.

# Stopped on purpose it ends without an error, so that it stays stopped.
# launchd kills only this script when a stop takes 5 seconds. A server that
# hangs would live on, and keep every later one from starting.
stop= pid=
stop_server() {
  kill -TERM $pid
  ( sleep ${STOP_SECONDS}; kill -9 $pid 2>/dev/null ) &
}
trap 'stop=1; [ -z "$pid" ] || stop_server' TERM INT HUP

cd ${sh(dir)} || exit 1
if [ -e trial ]; then
  if [ ! -e trial.started ] && touch trial.started; then
    sync
    [ -z "$stop" ] || exit 0
    ${SERVICE_DIR_ENV}=${sh(dir)}
    export ${SERVICE_DIR_ENV}
    # Not in place of this script: ending without an error before it showed
    # that it works must also lead to another start.
    ./tdsrv "$@" &
    pid=$!
    # A stop from just before there was a server to pass it on to.
    [ -z "$stop" ] || stop_server
    ( sleep ${TRIAL_SECONDS}; [ ! -e trial ] || kill -9 $pid ) &
    wait $pid
    code=$?
    while kill -0 $pid 2>/dev/null; do
      wait $pid
      code=$?
    done
    [ -z "$stop" ] || exit 0
    [ ! -e trial ] || exit ${EXIT_RESTART}
    exit $code
  else
    { IFS= read -r from; IFS= read -r to; IFS= read -r db; } < trial
    if [ -e "$db.before-update" ]; then
      rm -f "$db-wal" "$db-shm" && sync && mv -f "$db.before-update" "$db" || exit 1
    fi
    if [ -e tdsrv.previous ]; then
      mv -f tdsrv.previous tdsrv || exit 1
    fi
    sync
    mv -f trial trial.failed || exit 1
    rm -f trial.started
    sync
    echo "Version $to did not show that it works. Version $from and its database are back."
  fi
fi
[ -z "$stop" ] || exit 0
${SERVICE_DIR_ENV}=${sh(dir)}
export ${SERVICE_DIR_ENV}
exec ./tdsrv "$@"
`
}

function syncDir(dir: string) {
  const fd = openSync(dir, 'r')
  try {
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

/** Write a file so that after a power loss it is there whole, or as it was before. */
export function writeDurable(path: string, data: string, mode = 0o600) {
  const tmp = `${path}.tmp`
  const fd = openSync(tmp, 'w', mode)
  try {
    writeSync(fd, data)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  renameSync(tmp, path)
  syncDir(dirname(path))
}

/** Put the program in its folder with the script that starts it. */
export function placeProgram(program: string, dir: string): ProgramFiles {
  const f = programFiles(dir)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (!existsSync(f.program) || statSync(f.program).ino !== statSync(program).ino) {
    copyFile(program, `${f.program}.tmp`)
    renameSync(`${f.program}.tmp`, f.program)
  }
  writeDurable(f.run, runScript(dir), 0o700)
  return f
}

/** By a program of its own: closing the database file in this process would drop SQLite's locks on it. It clones where the disk can. */
function copyFile(from: string, to: string) {
  const r = spawnSync('cp', ['--', from, to], { encoding: 'utf8' })
  if (r.status !== 0) {
    rmSync(to, { force: true })
    throw new Error(`Could not copy ${basename(from)}: ${r.stderr?.trim() || r.error?.message || `cp ended with ${r.status}`}`)
  }
  const fd = openSync(to, 'r')
  try {
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

/** Can this process replace what is in `dir`? */
export function writable(dir: string): boolean {
  try {
    accessSync(dir, constants.W_OK | constants.X_OK)
    return true
  } catch {
    return false
  }
}

/**
 * Steps 1 to 4. The server has stopped, and this process ends right after it.
 * Throws with nothing changed. Nothing here waits for anything else to run in
 * this process, so nobody can write between the copy and the swap.
 */
export function swapIn(f: ProgramFiles, v: { from: string; to: string }, db: string) {
  if (/[\n\r]/.test(db)) throw new Error('The path of the database has a line break in it')
  const copy = databaseCopy(db)
  const undo = () => {
    // The trial first: without it, the rest means nothing.
    rmSync(f.trial, { force: true })
    rmSync(copy, { force: true })
  }
  const lock = new Database(db)
  try {
    lock.exec('PRAGMA busy_timeout = 5000')
    // Everything into the one file, then keep other processes (`tdsrv pair`) from writing until this one is gone.
    const deadline = performance.now() + 5000
    for (;;) {
      const { busy } = lock.query('PRAGMA wal_checkpoint(TRUNCATE)').get() as { busy: number }
      lock.exec('BEGIN IMMEDIATE')
      if (!busy && !statSync(`${db}-wal`, { throwIfNoEntry: false })?.size) break
      lock.exec('ROLLBACK')
      if (performance.now() > deadline) throw new Error('Another program keeps the database busy')
      Bun.sleepSync(20)
    }
    copyFile(db, `${copy}.tmp`)
    renameSync(`${copy}.tmp`, copy)
    syncDir(dirname(db))
    for (const old of [f.started, f.failed, f.error, `${f.previous}.tmp`]) rmSync(old, { force: true })
    linkSync(f.program, `${f.previous}.tmp`)
    renameSync(`${f.previous}.tmp`, f.previous)
    writeDurable(f.trial, `${v.from}\n${v.to}\n${db}\n`)
    renameSync(f.next, f.program)
    syncDir(f.dir)
  } catch (e) {
    undo()
    lock.close()
    throw e
  }
}

export interface Trial {
  from: string
  to: string
  db: string
}

const readTrial = (path: string): Trial | null => {
  try {
    const [from, to, db] = readFileSync(path, 'utf8').split('\n')
    return { from, to, db }
  } catch {
    return null
  }
}

/**
 * First thing when a service starts: is this version being tried? A trial of
 * another version means the swap never happened (step 3 without 4): cleared.
 */
export function startedAsTrial(f: ProgramFiles, version: string): Trial | null {
  const t = readTrial(f.trial)
  if (!t || t.to === version) return t
  endTrial(f, t)
  return null
}

/** This version works, or was never put in place: from here on nothing is put back. Durable before it returns. */
export function endTrial(f: ProgramFiles, t: Trial) {
  rmSync(f.trial)
  syncDir(f.dir)
  for (const p of [f.started, f.error, databaseCopy(t.db)]) rmSync(p, { force: true })
}

/** The trial that failed and was undone before this start, with what the new version said. `forget` once that is written down. */
export function undoneTrial(f: ProgramFiles): (Trial & { error?: string; forget(): void }) | null {
  const t = readTrial(f.failed)
  if (!t) return null
  let error: string | undefined
  try {
    error = readFileSync(f.error, 'utf8').trim().slice(0, 500) || undefined
  } catch {
    /* it said nothing */
  }
  return {
    ...t,
    error,
    forget() {
      rmSync(f.failed, { force: true })
      rmSync(f.error, { force: true })
    }
  }
}

/** An update is being put in place right now: what another command writes to the database could be undone. */
export const updating = (dataDir: string) => existsSync(programFiles(programDir(dataDir)).trial)

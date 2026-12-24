import { closeSync, fsyncSync, ftruncateSync, openSync, statfsSync, statSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import { RESERVE_FILE } from './paths'

const MB = 1024 * 1024
/** More than SQLite's write-ahead log ever grows to (about 4 MB), so that many cancels fit. */
export const RESERVE_BYTES = 8 * MB
/** What other programs keep when the space is taken back. */
const MARGIN = MB
/** Given back at a time: little, since any program may use it. */
const STEP = 16 * 1024
/** What opening the database can take: SQLite's side files, the lock and the runtime file. */
const OPEN_BYTES = 256 * 1024

/** Did a write fail for lack of space? */
export const isDiskFull = (e: unknown) => (e as { code?: string } | null)?.code === 'SQLITE_FULL'
/** Also what SQLite says when it can't make or grow a side file, or a disk quota is used up. */
const maybeFull = (e: unknown) => /^SQLITE_(FULL|CANTOPEN|IOERR_(WRITE|SHM))/.test(String((e as { code?: string } | null)?.code))

/**
 * Disk space kept for cancels: a file in the data folder that gives some of
 * its space back when a cancel can't be saved for lack of it. Its size on disk
 * is all there is to know, so a restart changes nothing.
 */
export class DiskReserve {
  private path: string

  constructor(private dir: string) {
    this.path = join(dir, RESERVE_FILE)
  }

  /** Bytes kept. */
  get held(): number {
    return statSync(this.path, { throwIfNoEntry: false })?.size ?? 0
  }

  /** Bytes the server can still write; Infinity where the file system doesn't say. */
  free(): number {
    try {
      const s = statfsSync(this.dir)
      return s.blocks ? (process.getuid?.() === 0 ? s.bfree : s.bavail) * s.bsize : Infinity
    } catch {
      return Infinity
    }
  }

  /** Take back what is missing, once there is room for it. Is all of it kept, with room beside it? */
  fill(): boolean {
    try {
      const missing = RESERVE_BYTES - this.held
      if (this.free() < missing + MARGIN) return false
      if (missing <= 0) return true
      const fd = openSync(this.path, 'a', 0o600)
      try {
        // Random, so that no file system stores less than all of it.
        for (let left = missing; left > 0; ) left -= writeSync(fd, crypto.getRandomValues(new Uint8Array(Math.min(left, 65_536))))
        fsyncSync(fd)
      } finally {
        closeSync(fd)
      }
      return true
    } catch {
      return false
    }
  }

  /** Give one step back. False when nothing is left. */
  private release(): boolean {
    try {
      const { held } = this
      if (!held) return false
      const fd = openSync(this.path, 'r+')
      try {
        ftruncateSync(fd, Math.max(0, held - STEP))
        // Some file systems free the space only once this is on disk.
        fsyncSync(fd)
      } finally {
        closeSync(fd)
      }
      return true
    } catch {
      return false
    }
  }

  /** Before the server opens the database on a full disk. `first` throws when this process is not to be the server: any other would use up what is kept for cancels. */
  makeRoomToOpen(first: () => void) {
    if (!this.held || this.free() >= OPEN_BYTES) return
    first()
    for (let n = 0; n < OPEN_BYTES && this.free() < OPEN_BYTES; n += STEP) if (!this.release()) return
  }

  /** Save something of a cancel: with space from here when the disk is full. `fn` starts over each time. */
  forCancel<T>(fn: () => T): T {
    for (;;) {
      try {
        return fn()
      } catch (e) {
        if (!maybeFull(e) || !this.release()) throw e
      }
    }
  }
}

import { existsSync, readFileSync, renameSync, rmSync } from 'node:fs'
import type { ServerUpdate, ServerUpdateResult } from '@tasty-desk/protocol'
import { writeSecretFile } from '../config'
import { undoneTrial, writable, type ProgramFiles } from './files'
import { AT_THE_WEEKEND, marketsClosed, when } from './hours'
import { download, findRelease, needSpace, NetworkError, sha256, UpdateError, type Found } from './release'

const MIN = 60_000
const HOUR = 60 * MIN

/** An order whose answer was lost: who it is, for the user, and how to know it again. */
export interface LostOrder {
  id: string
  name: string
}

/** What the order engine and the rest of the server say about being stopped now. */
export interface Quiet {
  /** something is on its way to tastytrade, or tastytrade has not said what came of a cancel: never interrupted */
  sending(): string | null
  /** sends whose outcome is unknown */
  lost(): LostOrder[]
  /** what an update that nobody asked for also waits for: an open review, an approval, a calculation */
  open(): string | null
}

/** An unknown outcome holds an update back this long: the time in which its order is most likely still found. */
const LOST_MS = 24 * HOUR

export interface UpdaterOptions {
  version: string
  /** the program's name in a release; undefined: none is built for this computer */
  asset?: string
  /** where a service keeps its program; without it this server can't replace itself */
  files?: ProgramFiles
  /** why it can't, and the exact next step */
  cannot?: { why: string; fix?: string }
  /** the config's `autoUpdate` */
  automatic: boolean
  api: string
  key: string
  quiet: Quiet
  /**
   * Put `to` in place and restart. Runs up to its first `await` without letting
   * anything else in, and answers a reason if something is in the way after
   * all. Ends the process otherwise.
   */
  install(v: { from: string; to: string }): Promise<string | null>
  /** size of what is copied before the swap */
  databaseBytes(): number
  changed(u: ServerUpdate): void
  log(line: string): void
  /** tests */
  timing?: Partial<typeof TIMING>
  now?: () => number
}

const TIMING = {
  /** first look after the start, and between two looks */
  first: MIN,
  every: 4 * HOUR,
  /** after a look that failed */
  retry: 30 * MIN,
  /** what GitHub said counts as new for this long */
  fresh: 10 * MIN,
  /** a request that can't be carried out for this long is dropped */
  giveUp: 10 * MIN,
  tick: 1000,
  /** a download from which nothing arrives for this long is broken off */
  stall: MIN,
  /** how far the clock may be off for the market hours to be believed */
  clock: 5 * MIN
}

/** Kept beside the program, not in the database: going back must not forget why. */
interface State {
  /** what `tdsrv version`, `doctor` and `update` show */
  status?: ServerUpdate
  last?: ServerUpdateResult
  checkedAt?: number
  /** not tried again by itself */
  failed?: { version: string; reason: string }
  /** set right before the swap: who becomes what */
  installing?: { from: string; to: string }
  /** for each lost order, how long this server has run since (ms) */
  lost?: Record<string, number>
}

export function readState(f: ProgramFiles): State {
  try {
    const s = JSON.parse(readFileSync(f.state, 'utf8'))
    return s && typeof s === 'object' && !Array.isArray(s) ? s : {}
  } catch {
    return {}
  }
}

/**
 * The server's own updates: looks for a release, has it ready early, and puts
 * it in place when nothing is in the way. All of it happens in the one server
 * of a data folder, whoever asks (a timer, an app, `tdsrv update`), so two
 * updates can't meet.
 */
export class Updater {
  private state: State
  private status: ServerUpdate
  private found: Found | null = null
  private clockOff = NaN
  private timer: ReturnType<typeof setInterval> | null = null
  private stopping = new AbortController()
  private working: Promise<void> | null = null
  private looking: Promise<void> | null = null
  /** what went wrong, and stands until the next look */
  private trouble: { reason: string; fix?: string } | undefined
  /** monotonic: a clock that is set changes none of these */
  private nextLook: number
  private lookedAt = -Infinity
  private requestedAt: number | undefined
  private waitingSince: number | undefined
  private countedAt = performance.now()
  private savedAt = performance.now()
  /** the program at `next`, checked since the last look */
  private ready: { sha256: string; at: number } | undefined
  private readonly t: typeof TIMING

  constructor(private o: UpdaterOptions) {
    this.t = { ...TIMING, ...o.timing }
    this.nextLook = performance.now() + this.t.first
    this.state = o.files ? readState(o.files) : {}
    const cannot =
      o.cannot ??
      (!o.asset
        ? { why: 'No server program is released for this kind of computer.' }
        : !o.files
          ? { why: 'This server does not run as a service.' }
          : !writable(o.files.dir)
            ? { why: `This server can't write to ${o.files.dir}, where its program is.`, fix: `sudo chown -R "$USER" ${JSON.stringify(o.files.dir)}` }
            : undefined)
    this.status = { version: o.version, state: 'unknown', requested: false, canUpdate: !cannot, cannot: cannot?.why, fix: cannot?.fix, automatic: o.automatic, checkedAt: this.state.checkedAt, last: this.state.last }
  }

  get view(): ServerUpdate {
    return this.status
  }

  /** The server is open: write down how the last update ended, and begin to look. */
  start() {
    this.recordResult()
    this.set({ state: 'unknown' })
    this.timer = setInterval(() => void this.tick(), this.t.tick)
  }

  stop() {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    this.stopping.abort(new Error('the server is stopping'))
  }

  private now() {
    return this.o.now?.() ?? Date.now()
  }

  private recordResult() {
    const { files, version } = this.o
    if (!files) return
    const undone = undoneTrial(files)
    const was = this.state.installing
    this.state.installing = undefined
    if (undone) this.wentBack(undone, undone.error ?? 'It stopped, or did not answer in time.')
    else if (was?.to === version) {
      this.state.last = { ...was, at: this.now(), result: 'updated' }
      this.state.failed = undefined
      this.o.log(`Update: from version ${was.from} to ${was.to}.`)
    }
    // Kept until it is written down: a full disk must not make the server try that version again.
    if (this.save()) undone?.forget()
  }

  private wentBack(v: { from: string; to: string }, why: string) {
    const reason = sentence(why)
    this.state.last = { from: v.from, to: v.to, at: this.now(), result: 'went_back', reason }
    this.state.failed = { version: v.to, reason }
    this.o.log(`Update: version ${v.to} was not installed: ${reason} Version ${v.from} runs, with everything as it was before. ${v.to} is not tried again by itself.`)
  }

  /** The server had stopped for it already, and it could not be put in place. The next start says so. */
  failedToInstall(v: { from: string; to: string }, reason: string) {
    this.state.installing = undefined
    this.wentBack(v, reason)
    this.save()
  }

  private save(): boolean {
    if (!this.o.files) return true
    this.savedAt = performance.now()
    try {
      writeSecretFile(this.o.files.state, JSON.stringify({ ...this.state, status: this.status }))
      return true
    } catch (e) {
      this.o.log(`Update: could not write ${this.o.files.state}: ${(e as Error).message}`)
      return false
    }
  }

  private set(p: Pick<ServerUpdate, 'state'> & Pick<Partial<ServerUpdate>, 'progress' | 'reason' | 'fix'>) {
    const was = this.status
    const next: ServerUpdate = {
      version: was.version,
      latest: this.found?.version,
      checkedAt: this.state.checkedAt,
      requested: this.requestedAt !== undefined,
      canUpdate: was.canUpdate,
      cannot: was.cannot,
      automatic: was.automatic,
      last: this.state.last,
      ...p,
      fix: was.canUpdate ? p.fix : was.fix
    }
    if (JSON.stringify(next) === JSON.stringify(was)) return
    this.status = next
    const line = describeState(next)
    if (line && line !== describeState(was) && next.state !== 'current') this.o.log(`Update: ${line}`)
    // The progress of a download is for whoever watches.
    if (next.state !== 'downloading' || was.state !== 'downloading' || next.requested !== was.requested) this.save()
    this.o.changed(next)
  }

  // ------------------------------------------------------------ asking

  /** Look for a release now, whatever the config says, and answer with what is known then. */
  async check(): Promise<ServerUpdate> {
    // However often it is asked: GitHub limits how often it answers.
    if (performance.now() - this.lookedAt > Math.min(30_000, this.t.fresh)) {
      try {
        await this.look()
        this.set(this.resting() ?? (['unknown', 'current', 'failed'].includes(this.status.state) ? { state: 'available' } : this.status))
      } catch (e) {
        this.fail(e, true)
      }
    }
    return this.status
  }

  /** Somebody wants the newest release now. A second time changes nothing. */
  request(): ServerUpdate {
    if (this.want()) void this.tick()
    return this.status
  }

  private want(): boolean {
    if (!this.status.canUpdate || this.requestedAt !== undefined || this.status.state === 'installing') return false
    this.requestedAt = performance.now()
    this.waitingSince = undefined
    this.trouble = undefined
    if (performance.now() - this.lookedAt > this.t.fresh) this.nextLook = 0
    this.set({ state: this.status.state === 'failed' ? 'unknown' : this.status.state, progress: this.status.progress })
    return true
  }

  private fail(e: unknown, asked = this.requestedAt !== undefined) {
    if (this.stopping.signal.aborted) return
    this.nextLook = performance.now() + this.t.retry
    this.requestedAt = undefined
    // Until the next look nothing is tried again, neither a look nor a download.
    this.trouble = { reason: sentence((e as Error).message), fix: e instanceof UpdateError ? e.fix : undefined }
    // Being offline for a while is no news, unless somebody is waiting for the answer.
    if (e instanceof NetworkError && !asked) {
      this.o.log(`Update: ${e.message}`)
      if (this.status.state === 'downloading') this.set({ state: 'available' })
      return
    }
    this.set({ state: 'failed', ...this.trouble })
  }

  // ------------------------------------------------------------ one round

  /** One round at a time. */
  private tick(): Promise<void> {
    // `tdsrv update` asks through this file: only who may write in the program's folder can.
    const asked = this.o.files?.request
    if (asked && existsSync(asked)) {
      this.want()
      rmSync(asked, { force: true })
    }
    this.working ??= this.round()
      .catch((e) => this.fail(e))
      .finally(() => (this.working = null))
    return this.working
  }

  /** The state while nothing is to be done, or undefined when there is something to install. */
  private resting(): Parameters<Updater['set']>[0] | undefined {
    if (!this.found) return this.lookedAt > 0 ? { state: 'current' } : { state: 'unknown' }
    if (!this.status.canUpdate) return { state: 'available' }
    if (this.requestedAt !== undefined) return undefined
    if (!this.o.automatic) return { state: 'available' }
    const { version } = this.found
    const { failed } = this.state
    if (failed?.version !== version) return undefined
    return { state: 'failed', reason: `Version ${version} is not installed by itself, because it failed here before: ${failed.reason}`, fix: 'Nothing to do: the next version is installed as usual. To try this one again: tdsrv update' }
  }

  private async round() {
    this.countLost()
    const { files } = this.o
    const requested = () => this.requestedAt !== undefined
    if (!requested() && !this.o.automatic) return
    if (performance.now() >= this.nextLook) await this.look()
    if (this.trouble) return
    const rest = this.resting()
    if (rest) {
      this.requestedAt = undefined
      return this.set(rest)
    }
    if (!files || !this.found) return
    const to = this.found
    await this.fetch(to, files)
    if (this.found?.sha256 !== to.sha256) return

    const wait = this.inTheWay()
    if (wait) {
      this.waitingSince ??= performance.now()
      if (requested() && performance.now() - this.waitingSince >= this.t.giveUp)
        return this.fail(new UpdateError(`${wait} The request was dropped after ${Math.max(1, Math.round(this.t.giveUp / MIN))} minutes.`, `Ask again later${this.o.automatic ? '; without that, it installs at the weekend while markets are closed.' : '.'}`))
      return this.set({ state: 'waiting', reason: wait })
    }
    this.waitingSince = undefined
    // Right before: is this still the newest, is it still what was signed, and is the clock right?
    if (performance.now() - this.lookedAt > this.t.fresh) {
      await this.look()
      return
    }
    if (!requested() && !(this.clockOff <= this.t.clock))
      return this.set({ state: 'waiting', reason: `This computer's clock and GitHub's differ by more than ${this.t.clock / MIN} minutes, so the server can't tell whether markets are closed.`, fix: 'Set the clock (Linux: sudo timedatectl set-ntp true), or install now: tdsrv update' })
    needSpace(files.dir, this.o.databaseBytes())
    // It may have been lying there for days: what goes in is what was signed.
    if ((await sha256(files.next)) !== to.sha256) {
      this.ready = undefined
      throw new UpdateError(`The program of version ${to.version} changed on the disk after it was checked, so it was not installed.`, 'Nothing to do: it is downloaded again next time.')
    }
    if (this.inTheWay()) return

    this.state.installing = { from: this.o.version, to: to.version }
    this.set({ state: 'installing' })
    // Without this the next start could not say how it ended.
    const no = this.save() ? await this.o.install({ from: this.o.version, to: to.version }) : `The server can't write to ${files.dir}.`
    this.state.installing = undefined
    if (no) this.set({ state: 'waiting', reason: no })
  }

  private look(): Promise<void> {
    this.looking ??= this.ask().finally(() => (this.looking = null))
    return this.looking
  }

  private async ask() {
    this.nextLook = performance.now() + this.t.every
    const { api, key, version, asset } = this.o
    if (!asset) return
    const { release, clockOff } = await findRelease({ api, key, running: version, name: asset, stop: this.stopping.signal })
    this.found = release
    this.clockOff = clockOff
    this.lookedAt = performance.now()
    this.state.checkedAt = this.now()
    this.trouble = undefined
  }

  /** Have the checked program ready. What is there already is checked again after each look: it may be days old, or half of one. */
  private async fetch(to: Found, files: ProgramFiles) {
    if (this.ready?.sha256 === to.sha256 && this.ready.at >= this.lookedAt && existsSync(files.next)) return
    if ((await sha256(files.next)) !== to.sha256) {
      this.set({ state: 'downloading', progress: 0 })
      let told = 0
      const part = `${files.next}.part`
      await download(to, part, {
        stop: this.stopping.signal,
        stallMs: this.t.stall,
        progress: (p) => {
          if (p - told < 0.02) return
          told = p
          this.set({ state: 'downloading', progress: Math.round(p * 100) / 100 })
        }
      })
      renameSync(part, files.next)
    }
    this.ready = { sha256: to.sha256, at: performance.now() }
  }

  /** Why not now, or null. */
  private inTheWay(): string | null {
    const { quiet } = this.o
    const always = quiet.sending() ?? this.lostOrder()
    if (always || this.requestedAt !== undefined) return always
    if (!marketsClosed(this.now())) return AT_THE_WEEKEND
    return quiet.open()
  }

  // ------------------------------------------------------------ lost orders

  /**
   * How long each lost order is lost, counted by this server while it runs.
   * No clock is asked: neither one that is wrong now nor one that was wrong
   * when the order went out can make it look older. Time the server was off
   * isn't counted, which only waits longer.
   */
  private countLost() {
    if (!this.o.files) return
    const now = performance.now()
    const passed = now - this.countedAt
    this.countedAt = now
    const before = this.state.lost ?? {}
    const lost = this.o.quiet.lost()
    this.state.lost = lost.length ? Object.fromEntries(lost.map(({ id }) => [id, Object.hasOwn(before, id) ? before[id] + passed : 0])) : undefined
    const isNew = lost.length !== Object.keys(before).length
    if (isNew || (lost.length && now - this.savedAt > 5 * MIN)) this.save()
  }

  private lostOrder(): string | null {
    const left = this.o.quiet.lost().map((l) => ({ ...l, ms: LOST_MS - (this.state.lost?.[l.id] ?? 0) })).filter((l) => l.ms > 0)
    if (!left.length) return null
    const last = left.reduce((a, b) => (b.ms > a.ms ? b : a))
    // To the quarter of an hour, so that the text doesn't change with every look.
    const until = when(Math.ceil((this.now() + last.ms) / (15 * MIN)) * 15 * MIN)
    return `The outcome of ${left.map((l) => l.name).slice(0, 3).join(', ')}${left.length > 3 ? ` and ${left.length - 3} more` : ''} is unknown. An update waits until that is settled, or until ${until}.`
  }
}

/** Reasons are shown as they are, also those that come from the system without a full stop. */
const sentence = (s: string) => (/[.!?]$/.test(s) ? s : `${s}.`)

/** One line for the log and the command line; empty when there is nothing to say. */
export function describeState(u: ServerUpdate): string {
  const more = [u.reason, u.state === 'failed' || u.state === 'waiting' ? u.fix : undefined].filter(Boolean).join(' ')
  switch (u.state) {
    case 'unknown':
      return ''
    case 'current':
      return `version ${u.version} is the newest.`
    case 'available':
      return `version ${u.latest} is out.${u.canUpdate ? (u.automatic ? '' : ' Automatic updates are off (autoUpdate in config.json). To install it: tdsrv update') : ` ${u.cannot}${u.fix ? ` To update: ${u.fix}` : ''}`}`
    case 'downloading':
      return `downloading version ${u.latest}.`
    case 'installing':
      return `installing version ${u.latest}; the server restarts now.`
    case 'waiting':
      return `version ${u.latest} is ready. ${more}${u.reason === AT_THE_WEEKEND ? ' To install it now: tdsrv update, or Update in the app.' : ''}`
    default:
      return more
  }
}

export function describeLast(l: ServerUpdateResult | undefined): string {
  if (!l) return 'no update installed yet'
  return l.result === 'updated' ? `updated from ${l.from} to ${l.to} on ${when(l.at)}` : `version ${l.to} was not installed on ${when(l.at)} (${l.reason?.replace(/\.$/, '') ?? 'see the log'}), so ${l.from} still runs`
}

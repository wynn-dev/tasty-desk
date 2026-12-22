import { useMemo, useSyncExternalStore } from 'react'
import { probAboveStrike, yearsToExpiry, type SmilePoint } from '@shared/options'
import type { ChainExpiration, Quote } from '@shared/types'
import { getLiveQuote, release, retain } from '../../store/quotes'

// The chain only streams the strikes on screen. Put/call ratios, strikes by
// delta and the probability of profit need the whole expiration, so it is read
// in passes: a few strikes are subscribed, their first values kept, and they
// are let go again. Shared by every panel in the window that shows the
// expiration, one pass at a time, and only while somebody is looking.

/** symbols subscribed at once */
const CHUNK = 120
/** longest wait for a chunk: contracts that never traded may send nothing */
const CHUNK_MS = 1500
const POLL_MS = 100
const REFRESH_MS = 60_000
/** let the panel's own quotes arrive first */
const START_MS = 400

export interface ScanSide {
  delta?: number
  iv?: number
  openInterest?: number
  volume?: number
}

export interface ScanRow {
  strike: number
  call: ScanSide
  put: ScanSide
}

export interface ExpirationScan {
  /** ascending by strike */
  rows: ScanRow[]
  callVolume: number
  putVolume: number
  callOi: number
  putOi: number
  /** contracts that reported any volume or open interest, of `contracts` */
  reported: number
  contracts: number
  /** ms epoch when the pass finished */
  at: number
}

interface Job {
  exp: ChainExpiration
  refs: number
  data?: ExpirationScan
  listeners: Set<() => void>
  timer: number | null
}

const jobs = new Map<string, Job>()
const queue: string[] = []
let running = false

/** Unique per underlying and expiration: the first contract's symbol. */
const jobKey = (e: ChainExpiration) => e.strikes[0]?.callStreamer ?? ''

const side = (q: Quote | undefined): ScanSide => (q ? { delta: q.delta, iv: q.iv, openInterest: q.openInterest, volume: q.volume } : {})

/** Totals of a finished pass. */
export function summarize(rows: ScanRow[], at: number): ExpirationScan {
  const out: ExpirationScan = { rows, callVolume: 0, putVolume: 0, callOi: 0, putOi: 0, reported: 0, contracts: rows.length * 2, at }
  for (const r of rows) {
    out.callVolume += r.call.volume ?? 0
    out.putVolume += r.put.volume ?? 0
    out.callOi += r.call.openInterest ?? 0
    out.putOi += r.put.openInterest ?? 0
    for (const s of [r.call, r.put]) if (s.volume !== undefined || s.openInterest !== undefined) out.reported++
  }
  return out
}

async function readChunk(syms: string[]): Promise<void> {
  // A symbol seen before still holds its old quote: wait for a newer one.
  const before = syms.map((s) => getLiveQuote(s)?.ts)
  retain(syms)
  const until = performance.now() + CHUNK_MS
  const fresh = (s: string, i: number) => {
    const q = getLiveQuote(s)
    return !!q && q.ts !== before[i] && q.openInterest !== undefined && q.delta !== undefined
  }
  while (performance.now() < until && !syms.every(fresh)) await new Promise((r) => setTimeout(r, POLL_MS))
}

async function pass(job: Job): Promise<void> {
  const rows: ScanRow[] = []
  const strikes = job.exp.strikes
  for (let i = 0; i < strikes.length; i += CHUNK / 2) {
    const part = strikes.slice(i, i + CHUNK / 2)
    const syms = part.flatMap((s) => [s.callStreamer, s.putStreamer]).filter(Boolean)
    try {
      await readChunk(syms)
      for (const s of part) rows.push({ strike: s.strike, call: side(getLiveQuote(s.callStreamer)), put: side(getLiveQuote(s.putStreamer)) })
    } finally {
      release(syms)
    }
    if (!job.refs) return
  }
  const data = summarize(rows, Date.now())
  // Nothing came at all (stream down): keep what there was and try again later.
  if (!data.reported && !rows.some((r) => r.call.delta !== undefined)) return
  job.data = data
  for (const l of job.listeners) l()
}

async function run() {
  if (running) return
  running = true
  try {
    for (let k = queue.shift(); k !== undefined; k = queue.shift()) {
      const job = jobs.get(k)
      if (!job?.refs) continue
      if (!document.hidden) await pass(job).catch((e) => console.warn('[scan]', e))
      if (job.refs) arm(k, job, job.data ? REFRESH_MS : 3000)
    }
  } finally {
    running = false
  }
}

function arm(key: string, job: Job, ms: number) {
  if (job.timer !== null) clearTimeout(job.timer)
  job.timer = window.setTimeout(() => {
    job.timer = null
    if (!queue.includes(key)) queue.push(key)
    void run()
  }, ms)
}

function watch(exp: ChainExpiration, cb: () => void): () => void {
  const key = jobKey(exp)
  let job = jobs.get(key)
  if (!job) jobs.set(key, (job = { exp, refs: 0, listeners: new Set(), timer: null }))
  job.exp = exp
  job.listeners.add(cb)
  if (job.refs++ === 0) arm(key, job, job.data && Date.now() - job.data.at < REFRESH_MS ? REFRESH_MS : START_MS)
  return () => {
    job.listeners.delete(cb)
    if (--job.refs === 0 && job.timer !== null) {
      clearTimeout(job.timer)
      job.timer = null
    }
  }
}

/** The whole expiration's greeks, volume and open interest, refreshed about once a minute. */
export function useExpirationScan(exp: ChainExpiration | undefined): ExpirationScan | undefined {
  const subscribe = useMemo(() => (cb: () => void) => (exp?.strikes.length ? watch(exp, cb) : () => {}), [exp])
  return useSyncExternalStore(subscribe, () => (exp?.strikes.length ? jobs.get(jobKey(exp))?.data : undefined))
}

/** Chance of finishing above each strike, from the scanned greeks. */
export function smileOf(exp: ChainExpiration, scan: ExpirationScan | undefined, spot: number | undefined): SmilePoint[] {
  if (!scan) return []
  const t = yearsToExpiry(exp.date, exp.settlement, scan.at)
  const out: SmilePoint[] = []
  for (const r of scan.rows) {
    const above = probAboveStrike(r.strike, spot, t, r.call, r.put)
    if (above !== undefined) out.push({ strike: r.strike, above })
  }
  return out
}

/** True once `ms` have passed since `key` last changed: "loading" turns into "not available". */
export function useSettled(key: string, ms: number): boolean {
  const store = useMemo(() => {
    let done = false
    return {
      get: () => done,
      sub: (cb: () => void) => {
        const t = setTimeout(() => {
          done = true
          cb()
        }, ms)
        return () => clearTimeout(t)
      }
    }
  }, [key, ms])
  return useSyncExternalStore(store.sub, store.get)
}

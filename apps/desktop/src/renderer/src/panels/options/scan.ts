import { useMemo, useSyncExternalStore } from 'react'
import type { ChainExpiration } from '@shared/types'
import { getLiveIv, getLiveQuote, onQuoteBatch, release, retain } from '../../store/quotes'

// The chain only streams the strikes on screen. Put/call ratios and strikes by
// delta need the whole expiration, so it is read
// in passes: a few strikes are subscribed, their first values kept, and they
// are let go again. Shared by every panel in the window that shows the
// expiration, one pass at a time, and only while a panel is subscribed.

/** symbols subscribed at once */
const CHUNK = 120
/** longest wait for a chunk: contracts that never traded may send nothing */
const CHUNK_MS = 1500
const REFRESH_MS = 60_000
/** Start on the next task, after the visible strikes queue their subscriptions. */
const START_MS = 0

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
  /** ms epoch when the pass began: nothing in it is older */
  at: number
}

interface Job {
  exp: ChainExpiration
  refs: number
  data?: ExpirationScan
  listeners: Set<() => void>
  timer: number | null
  cancelRead?: () => void
}

const jobs = new Map<string, Job>()
const queue: string[] = []
let running = false

/** Unique per underlying and expiration: the first contract's symbol. */
const jobKey = (e: ChainExpiration) => e.strikes[0]?.callStreamer ?? ''

const side = (sym: string): ScanSide => {
  const q = getLiveQuote(sym)
  return q ? { delta: q.delta, iv: getLiveIv(sym), openInterest: q.openInterest, volume: q.volume } : {}
}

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

async function readChunk(job: Job, syms: string[]): Promise<void> {
  // A symbol seen before still holds its old quote, and its last greeks are sent again: wait for a newer one with a live side.
  const before = syms.map((s) => getLiveQuote(s)?.ts)
  retain(syms)
  const fresh = (s: string, i: number) => {
    const q = getLiveQuote(s)
    return !!q && q.ts !== before[i] && q.openInterest !== undefined && q.delta !== undefined && getLiveIv(s) !== undefined
  }
  if (!syms.length) return
  await new Promise<void>((resolve) => {
    const done = () => {
      job.cancelRead = undefined
      off()
      clearTimeout(timer)
      resolve()
    }
    job.cancelRead = done
    const timer = setTimeout(done, CHUNK_MS)
    const off = onQuoteBatch(() => {
      if (syms.every(fresh)) done()
    })
  })
}

async function pass(job: Job): Promise<void> {
  const at = Date.now()
  const rows: ScanRow[] = []
  const strikes = job.exp.strikes
  for (let i = 0; i < strikes.length; i += CHUNK / 2) {
    const part = strikes.slice(i, i + CHUNK / 2)
    const syms = part.flatMap((s) => [s.callStreamer, s.putStreamer]).filter(Boolean)
    try {
      await readChunk(job, syms)
      if (!job.refs) return
      for (const s of part) rows.push({ strike: s.strike, call: side(s.callStreamer), put: side(s.putStreamer) })
    } finally {
      release(syms)
    }
  }
  const data = summarize(rows, at)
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
      await pass(job).catch((e) => console.warn('[scan]', e))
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
    if (--job.refs) return
    job.cancelRead?.() // a quiet contract must not delay the next expiration
    if (job.timer !== null) clearTimeout(job.timer)
    // Keep a fresh scan for a quick switch back, only until its next refresh.
    // arm cancels this eviction if another panel starts watching in the meantime.
    const left = job.data ? job.data.at + REFRESH_MS - Date.now() : 0
    if (left > 0) job.timer = window.setTimeout(() => jobs.delete(key), left)
    else jobs.delete(key)
  }
}

/** The whole expiration's greeks, volume and open interest, refreshed about once a minute. */
export function useExpirationScan(exp: ChainExpiration | undefined): ExpirationScan | undefined {
  const subscribe = useMemo(() => (cb: () => void) => (exp?.strikes.length ? watch(exp, cb) : () => {}), [exp])
  return useSyncExternalStore(subscribe, () => (exp?.strikes.length ? jobs.get(jobKey(exp))?.data : undefined))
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

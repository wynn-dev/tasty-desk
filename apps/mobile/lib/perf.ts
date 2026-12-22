// Startup and resume budgets, measured in the app against the native process
// start time (sysctl, via DeskKeys) so "cold launch" includes everything before
// JavaScript runs. Shown in Settings › Diagnostics and read by the perf tests.
import { DeskKeys } from './keys'
import { createStore } from './store'

export interface PerfMarks {
  /** epoch ms the process started (native), when known */
  processStart?: number
  jsStart: number
  /** first frame with content (cached or live) */
  firstContent?: number
  socketReady?: number
  /** first frame with a live quote */
  firstLive?: number
  /** last return to the foreground, and its first live quote */
  resumeStart?: number
  resumeLive?: number
  resumes: number[]
}

export const perf = createStore<PerfMarks>({ jsStart: Date.now(), resumes: [] })

if (DeskKeys) {
  DeskKeys.processStartMs()
    .then((ms) => perf.set((p) => ({ ...p, processStart: ms > 0 ? ms : undefined })))
    .catch(() => {})
}

function log() {
  // one line per milestone, for scripts/measure-startup.sh (os_log via console)
  console.log(`TDPERF ${JSON.stringify(budgets(perf.get()))}`)
}

export function mark(name: 'firstContent' | 'socketReady' | 'firstLive') {
  const p = perf.get()
  if (p[name] !== undefined) return
  perf.set({ ...p, [name]: Date.now() })
  log()
}

export function markResumeStart() {
  perf.set((p) => ({ ...p, resumeStart: Date.now(), resumeLive: undefined }))
}

export function markResumeLive() {
  const p = perf.get()
  if (p.resumeStart === undefined || p.resumeLive !== undefined) return
  const now = Date.now()
  perf.set({ ...p, resumeLive: now, resumes: [...p.resumes.slice(-19), now - p.resumeStart] })
  log()
}

/** Durations in ms from process start (or JS start when the native time is unknown). */
export function budgets(p: PerfMarks) {
  const t0 = p.processStart ?? p.jsStart
  const d = (t?: number) => (t === undefined ? undefined : Math.round(t - t0))
  return {
    base: p.processStart ? 'process' : 'js',
    jsStart: d(p.jsStart),
    firstContent: d(p.firstContent),
    socketReady: d(p.socketReady),
    firstLive: d(p.firstLive),
    resume: p.resumeStart && p.resumeLive ? Math.round(p.resumeLive - p.resumeStart) : undefined
  }
}

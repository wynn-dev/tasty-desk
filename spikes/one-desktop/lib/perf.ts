/**
 * In-app perf probe for the bench harness (scripts/bench.mjs). Prints one
 * `ONE_PERF {json}` line per second on stdout:
 *  - frames / frame intervals from requestAnimationFrame. One runs React on the
 *    main thread and drives rAF from the native frame clock, so a JS stall shows up
 *    as a long interval (One.Profiler is a no-op on macOS, so this is the probe).
 *  - market generator counters.
 * Also prints `ONE_FIRST_FRAME <epoch ms>` once both desks have painted with data.
 */
import { stats } from './market'

let started = false
const mounted = new Set<string>()

export function markDeskMounted(id: string) {
  if (mounted.has(id)) return
  mounted.add(id)
  if (mounted.size === 2) {
    // two frames after the commit: the first one that shows the mounted tree
    requestAnimationFrame(() => requestAnimationFrame(() => console.log(`ONE_FIRST_FRAME ${Date.now()}`)))
  }
}

export function startPerfProbe() {
  if (started) return
  started = true
  let frames = 0
  let last = 0
  // frame intervals in 0.5 ms buckets up to 100 ms (the rest in the last bucket)
  let hist = new Uint32Array(201)
  let maxMs = 0
  let over25 = 0
  let over50 = 0
  const loop = (t: number) => {
    if (last) {
      const dt = t - last
      hist[Math.min(200, Math.floor(dt * 2))]!++
      if (dt > maxMs) maxMs = dt
      if (dt > 25) over25++
      if (dt > 50) over50++
    }
    last = t
    frames++
    requestAnimationFrame(loop)
  }
  requestAnimationFrame(loop)
  let prev = performance.now()
  let prevEvents = 0, prevPatches = 0, prevGen = 0, prevNotify = 0
  setInterval(() => {
    const now = performance.now()
    const dt = (now - prev) / 1000
    prev = now
    const h: Record<string, number> = {}
    for (let i = 0; i < hist.length; i++) if (hist[i]) h[i / 2] = hist[i]!
    console.log(
      'ONE_PERF ' +
        JSON.stringify({
          t: Date.now(),
          fps: frames / dt,
          maxFrameMs: maxMs,
          framesOver25ms: over25,
          framesOver50ms: over50,
          hist: h,
          eventsPerSec: (stats.events - prevEvents) / dt,
          patchesPerSec: (stats.patches - prevPatches) / dt,
          genMsPerSec: (stats.genMs - prevGen) / dt,
          notifyMsPerSec: (stats.notifyMs - prevNotify) / dt,
          subscriptions: stats.subscriptions,
          symbols: stats.symbols
        })
    )
    prevEvents = stats.events
    prevPatches = stats.patches
    prevGen = stats.genMs
    prevNotify = stats.notifyMs
    frames = 0
    maxMs = 0
    over25 = 0
    over50 = 0
    hist = new Uint32Array(201)
  }, 1000)
}

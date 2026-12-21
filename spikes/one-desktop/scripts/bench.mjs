#!/usr/bin/env node
// Head-to-head bench: the One app (this spike) vs the Electron app (repo root), same
// workload, same external measurement for both.
//
//   node scripts/bench.mjs [--apps electron,one] [--runs 3] [--seconds 20] [--warmup 5]
//                          [--env TD_NO_CHART=1 ...] [--label name] [--no-build]
//
// Per run (apps alternate run by run to spread out drift in machine load):
//  - launch the app directly with a fresh profile; t0 = spawn time
//  - launch → both windows on screen: polled with CGWindowList (scripts/winlist.swift)
//  - launch → first content frame: One prints ONE_FIRST_FRAME (both desks mounted + 2 rAF);
//    Electron: latest first-contentful-paint of its two windows, read over CDP
//  - warmup (default 5 s) after both windows are on screen, then sample for 20 s:
//      CPU: every process of the app's tree, from cumulative CPU time (ps) per 1 s
//           interval, in % of ONE core. "busiest" = highest single process.
//      Memory: physical footprint of the tree (`footprint`, what Activity Monitor shows)
//           at mid-run and end; RSS from ps every second.
//      Frame pacing: requestAnimationFrame intervals inside the app. The One app runs its
//           own probe (lib/perf.ts); the identical probe is injected into each Electron
//           window over CDP. Reported per window-process for Electron, per app for One
//           (One drives every window from one JS thread and one rAF clock).
// Results: <repo>/bench-results/one-vs-electron-<stamp>.json (+ latest), next to the
// Electron bench's own JSON, which its in-app bench still writes (cross-check).
import { spawn, spawnSync, execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { cpus, loadavg, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

const here = dirname(new URL(import.meta.url).pathname)
const spike = resolve(here, '..')
const repo = resolve(spike, '../..')
const args = process.argv.slice(2)
const opt = (name, def) => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 ? args[i + 1] : def
}
const envArgs = {}
args.forEach((a, i) => {
  if (a === '--env') {
    const [k, ...v] = args[i + 1].split('=')
    envArgs[k] = v.join('=')
  }
})
const APPS = opt('apps', 'electron,one').split(',')
const RUNS = Number(opt('runs', '3'))
const SECONDS_RUN = Number(opt('seconds', '20'))
const WARMUP_RUN = Number(opt('warmup', '5'))
const LABEL = opt('label', '')
const OUT = resolve(opt('out', join(repo, 'bench-results')))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// ------------------------------------------------------------ build

const winlist = join(tmpdir(), 'td-winlist')
if (!existsSync(winlist)) execFileSync('swiftc', ['-O', join(here, 'winlist.swift'), '-o', winlist], { stdio: 'inherit' })

const ONE = process.env.ONE_BIN || join(process.env.HOME, '.local/bin/one')
const oneApp = join(spike, '.one/native/macos/one-desktop.app/Contents/MacOS/One')
if (!args.includes('--no-build')) {
  if (APPS.includes('one')) {
    const b = spawnSync(ONE, ['build', '--target', 'macos'], { cwd: spike, stdio: ['ignore', 'ignore', 'inherit'] })
    if (b.status !== 0) process.exit(b.status ?? 1)
  }
  if (APPS.includes('electron')) {
    const b = spawnSync('npx', ['electron-vite', 'build'], { cwd: repo, stdio: ['ignore', 'ignore', 'inherit'] })
    if (b.status !== 0) process.exit(b.status ?? 1)
  }
}
const electronBin = APPS.includes('electron') ? createRequire(join(repo, 'package.json'))('electron') : null

// ------------------------------------------------------------ process tree sampling

function psTable() {
  const out = execFileSync('ps', ['-A', '-o', 'pid=,ppid=,time=,rss=,comm='], { encoding: 'utf8' })
  const rows = new Map()
  for (const line of out.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\d+)\s+(.*)$/.exec(line)
    if (!m) continue
    rows.set(Number(m[1]), { pid: Number(m[1]), ppid: Number(m[2]), cpuSec: parseTime(m[3]), rssMB: Number(m[4]) / 1024, comm: m[5] })
  }
  return rows
}
function parseTime(s) {
  // [[dd-]hh:]mm:ss.cc
  let days = 0
  if (s.includes('-')) [days, s] = [Number(s.split('-')[0]), s.split('-')[1]]
  const parts = s.split(':').map(Number)
  let sec = 0
  for (const p of parts) sec = sec * 60 + p
  return days * 86400 + sec
}
function tree(rows, root) {
  const out = []
  const stack = [root]
  while (stack.length) {
    const pid = stack.pop()
    const r = rows.get(pid)
    if (!r) continue
    out.push(r)
    for (const c of rows.values()) if (c.ppid === pid) stack.push(c.pid)
  }
  return out
}
// Chromium process role from its --type= switch (macOS launches the GPU process with the
// plain "Electron Helper" binary, so the name alone is not enough).
const kinds = new Map()
function kind(pid) {
  if (kinds.has(pid)) return kinds.get(pid)
  let k = 'main'
  try {
    const a = execFileSync('ps', ['-o', 'args=', '-p', String(pid)], { encoding: 'utf8' })
    const t = /--type=([a-z-]+)/.exec(a)?.[1]
    k = !t ? 'main' : t === 'renderer' ? 'renderer' : t === 'gpu-process' ? 'gpu' : t === 'utility' ? (/NetworkService|network/.test(a) ? 'network' : 'utility') : t
  } catch {}
  kinds.set(pid, k)
  return k
}
function footprintMB(pids) {
  const file = join(tmpdir(), `td-fp-${process.pid}.json`)
  try {
    execFileSync('footprint', ['-f', 'bytes', '-j', file, ...pids.flatMap((p) => ['-p', String(p)])], { stdio: 'ignore' })
    const j = JSON.parse(readFileSync(file, 'utf8'))
    let total = 0
    const per = {}
    for (const p of j.processes ?? []) {
      const bytes = p.footprint ?? p['phys_footprint'] ?? 0
      per[p.pid] = bytes / 1048576
      total += bytes
    }
    return { totalMB: total / 1048576, per }
  } catch (e) {
    return { totalMB: NaN, per: {}, error: String(e.message ?? e) }
  }
}
function windowsOf(pids) {
  try {
    return JSON.parse(execFileSync(winlist, pids.map(String), { encoding: 'utf8' }))
  } catch {
    return []
  }
}
function machineLoad() {
  const top = execFileSync('ps', ['-A', '-o', '%cpu=,comm=', '-r'], { encoding: 'utf8' })
    .split('\n')
    .slice(0, 6)
    .map((l) => l.trim())
    .filter(Boolean)
  return { loadavg: loadavg(), topProcesses: top }
}

// ------------------------------------------------------------ CDP probe (Electron)

const PROBE = `(() => {
  if (globalThis.__tdProbe) return 'exists'
  const p = { frames: 0, last: 0, hist: new Uint32Array(201), max: 0, over25: 0, over50: 0, t0: performance.now() }
  const loop = (t) => {
    if (p.last) {
      const dt = t - p.last
      p.hist[Math.min(200, Math.floor(dt * 2))]++
      if (dt > p.max) p.max = dt
      if (dt > 25) p.over25++
      if (dt > 50) p.over50++
    }
    p.last = t
    p.frames++
    requestAnimationFrame(loop)
  }
  requestAnimationFrame(loop)
  p.reset = () => { p.frames = 0; p.hist = new Uint32Array(201); p.max = 0; p.over25 = 0; p.over50 = 0; p.t0 = performance.now() }
  p.read = () => {
    const h = {}
    for (let i = 0; i < p.hist.length; i++) if (p.hist[i]) h[i / 2] = p.hist[i]
    return JSON.stringify({ seconds: (performance.now() - p.t0) / 1000, frames: p.frames, maxFrameMs: p.max, framesOver25ms: p.over25, framesOver50ms: p.over50, hist: h })
  }
  globalThis.__tdProbe = p
  return 'ok'
})()`

async function cdpPages(port) {
  for (let i = 0; i < 200; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
      const pages = list.filter((t) => t.type === 'page')
      if (pages.length >= 2) return pages
    } catch {}
    await sleep(50)
  }
  return []
}
function cdp(url) {
  const ws = new WebSocket(url)
  let id = 0
  const pending = new Map()
  ws.onmessage = (m) => {
    const msg = JSON.parse(m.data)
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id)(msg)
      pending.delete(msg.id)
    }
  }
  const ready = new Promise((r, j) => {
    ws.onopen = r
    ws.onerror = j
  })
  return {
    async eval(expression) {
      await ready
      const n = ++id
      ws.send(JSON.stringify({ id: n, method: 'Runtime.evaluate', params: { expression, returnByValue: true, awaitPromise: true } }))
      const msg = await new Promise((r) => pending.set(n, r))
      return msg.result?.result?.value
    },
    close: () => ws.close()
  }
}

// ------------------------------------------------------------ frame stats

function frameStats(hist, seconds) {
  const entries = Object.entries(hist).map(([k, v]) => [Number(k), v]).sort((a, b) => a[0] - b[0])
  const n = entries.reduce((a, [, v]) => a + v, 0)
  const pctl = (q) => {
    let acc = 0
    for (const [k, v] of entries) {
      acc += v
      if (acc >= q * n) return k + 0.25
    }
    return NaN
  }
  return { fps: n / seconds, p50FrameMs: pctl(0.5), p95FrameMs: pctl(0.95), p99FrameMs: pctl(0.99), frames: n }
}
function mergeHist(list) {
  const h = {}
  for (const x of list) for (const [k, v] of Object.entries(x)) h[k] = (h[k] ?? 0) + v
  return h
}

// ------------------------------------------------------------ one run

function assertNoStaleInstances() {
  const out = execFileSync('ps', ['-A', '-o', 'pid=,comm='], { encoding: 'utf8' })
  const stale = out.split('\n').filter((l) => /one-desktop\.app|node_modules\/electron\/dist/.test(l))
  if (stale.length) throw new Error(`another instance is running, quit it first:\n${stale.join('\n')}`)
}

async function runOnce(app, i) {
  assertNoStaleInstances()
  const SECONDS = i === 99 ? 2 : SECONDS_RUN
  const WARMUP = i === 99 ? 1 : WARMUP_RUN
  const home = mkdtempSync(join(tmpdir(), `td-bench-${app}-`))
  const load = machineLoad()
  let child
  let firstFrameAt = null
  const onePerf = []
  let electronResult = null
  const t0 = Date.now()
  const port = 9333 + (i % 50)
  if (app === 'one') {
    child = spawn(oneApp, [], { env: { ...process.env, ...envArgs }, stdio: ['ignore', 'pipe', 'pipe'] })
  } else {
    const env = {
      ...process.env,
      TASTY_BENCH: '1',
      TASTY_DESK_HOME: home,
      // the in-app bench samples 21 s so the app outlives the external 20 s window
      TASTY_BENCH_SECONDS: String(SECONDS + 3),
      TASTY_BENCH_WARMUP: String(WARMUP),
      TASTY_MOCK_RATE: opt('rate', '10'),
      TASTY_BENCH_SYMBOLS: '150',
      TASTY_BENCH_OUT: OUT
    }
    delete env.ELECTRON_RUN_AS_NODE
    child = spawn(electronBin, [`--remote-debugging-port=${port}`, repo], { env, stdio: ['ignore', 'pipe', 'pipe'] })
  }
  let buf = ''
  child.stdout.on('data', (d) => {
    buf += String(d)
    let k
    while ((k = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, k)
      buf = buf.slice(k + 1)
      if (line.startsWith('ONE_FIRST_FRAME ')) firstFrameAt = Number(line.slice(16))
      else if (line.startsWith('ONE_PERF ')) onePerf.push(JSON.parse(line.slice(9)))
      else if (line.startsWith('BENCH_RESULT ')) electronResult = JSON.parse(line.slice(13))
    }
  })
  child.stderr.on('data', () => {})

  // launch → both windows on screen
  let windowsAt = null
  for (let k = 0; k < 2000 && windowsAt === null; k++) {
    const pids = tree(psTable(), child.pid).map((r) => r.pid)
    if (windowsOf(pids).length >= 2) windowsAt = Date.now()
    else await sleep(20)
  }
  if (windowsAt === null) throw new Error(`${app}: windows never appeared`)

  // Electron: attach the frame probe and read first-contentful-paint over CDP
  let pages = []
  let fcpAt = null
  if (app === 'electron') {
    const targets = await cdpPages(port)
    pages = targets.map((t) => cdp(t.webSocketDebuggerUrl))
    for (const p of pages) await p.eval(PROBE)
    for (let k = 0; k < 100 && fcpAt === null; k++) {
      const vals = await Promise.all(
        pages.map((p) => p.eval(`(() => { const e = performance.getEntriesByName('first-contentful-paint')[0]; return e ? performance.timeOrigin + e.startTime : null })()`))
      )
      if (vals.every((v) => typeof v === 'number')) fcpAt = Math.max(...vals)
      else await sleep(50)
    }
  }

  await sleep(Math.max(0, windowsAt + WARMUP * 1000 - Date.now()))
  for (const p of pages) await p.eval('__tdProbe.reset()')
  const start = Date.now()
  let prev = psTable()
  const samples = []
  let fpMid = null
  for (let s = 0; s < SECONDS; s++) {
    await sleep(start + (s + 1) * 1000 - Date.now())
    const rows = psTable()
    const procs = tree(rows, child.pid).map((r) => {
      const before = prev.get(r.pid)
      return { pid: r.pid, kind: app === 'one' ? 'main' : kind(r.pid), cpu: before ? (r.cpuSec - before.cpuSec) * 100 : 0, rssMB: r.rssMB }
    })
    prev = rows
    samples.push({ t: s + 1, procs })
    if (s === Math.floor(SECONDS / 2)) fpMid = footprintMB(procs.map((p) => p.pid))
  }
  const end = Date.now()
  const lastPids = samples.at(-1).procs.map((p) => p.pid)
  const fpEnd = footprintMB(lastPids)

  // frame pacing
  let frames
  if (app === 'one') {
    const inWin = onePerf.filter((x) => x.t > start + 500 && x.t <= end + 500)
    const fs = frameStats(mergeHist(inWin.map((x) => x.hist)), inWin.length)
    frames = {
      perWindow: null,
      ...fs,
      framesOver25ms: inWin.reduce((a, x) => a + x.framesOver25ms, 0),
      framesOver50ms: inWin.reduce((a, x) => a + x.framesOver50ms, 0),
      maxFrameMs: Math.max(...inWin.map((x) => x.maxFrameMs)),
      eventsPerSec: inWin.reduce((a, x) => a + x.eventsPerSec, 0) / inWin.length,
      patchesPerSec: inWin.reduce((a, x) => a + x.patchesPerSec, 0) / inWin.length,
      genMsPerSec: inWin.reduce((a, x) => a + x.genMsPerSec, 0) / inWin.length,
      subscriptions: inWin.at(-1)?.subscriptions
    }
  } else {
    const per = []
    for (const p of pages) per.push(JSON.parse(await p.eval('__tdProbe.read()')))
    for (const p of pages) p.close()
    const stats = per.map((x) => ({ ...frameStats(x.hist, x.seconds), framesOver25ms: x.framesOver25ms, framesOver50ms: x.framesOver50ms, maxFrameMs: x.maxFrameMs }))
    // the worse window decides how the app feels
    const worst = stats.slice().sort((a, b) => b.p95FrameMs - a.p95FrameMs)[0]
    frames = { perWindow: stats, ...worst }
  }

  // stop
  if (app === 'one') child.kill('SIGTERM')
  const exited = new Promise((r) => child.on('exit', r))
  await Promise.race([exited, sleep(15000)])
  if (child.exitCode === null) child.kill('SIGKILL')
  rmSync(home, { recursive: true, force: true })

  const avg = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length
  const sumCpu = (pred) => avg(samples.map((s) => s.procs.filter(pred).reduce((a, p) => a + p.cpu, 0)))
  const busiestPerSample = samples.map((s) => Math.max(...s.procs.map((p) => p.cpu)))
  // busiest process = the process with the highest mean CPU over the window
  const meanByPid = {}
  for (const s of samples) for (const p of s.procs) meanByPid[p.pid] = (meanByPid[p.pid] ?? 0) + p.cpu / samples.length
  const busiestPid = Object.entries(meanByPid).sort((a, b) => b[1] - a[1])[0]
  const kinds = {}
  for (const s of samples) for (const p of s.procs) kinds[p.kind] = (kinds[p.kind] ?? 0) + p.cpu / samples.length
  return {
    app,
    run: i,
    load,
    launch: { toWindowsMs: windowsAt - t0, toFirstContentMs: (app === 'one' ? firstFrameAt : fcpAt) ? (app === 'one' ? firstFrameAt : fcpAt) - t0 : null },
    cpu: {
      totalPct: sumCpu(() => true),
      busiestProcessPct: busiestPid ? busiestPid[1] : 0,
      busiestProcessKind: busiestPid ? samples.at(-1).procs.find((p) => String(p.pid) === busiestPid[0])?.kind : null,
      maxBusiestSamplePct: Math.max(...busiestPerSample),
      byKind: kinds
    },
    mem: {
      footprintMidMB: fpMid?.totalMB,
      footprintEndMB: fpEnd.totalMB,
      rssMB: avg(samples.map((s) => s.procs.reduce((a, p) => a + p.rssMB, 0))),
      processes: samples.at(-1).procs.length
    },
    frames,
    electronSelfReport: electronResult,
    samples
  }
}

// ------------------------------------------------------------ main

mkdirSync(OUT, { recursive: true })
// Prime: one unmeasured launch per app so neither pays first-launch costs (code-signature
// checks, dyld and font caches) inside a measured run.
if (!args.includes('--no-prime'))
  for (const app of APPS) {
    const r = await runOnce(app, 99).catch((e) => console.error(e))
    if (r) console.log(`${app.padEnd(8)} prime: launch→windows ${r.launch.toWindowsMs} ms (discarded)`)
    await sleep(2000)
  }
const results = []
for (let i = 0; i < RUNS; i++) {
  for (const app of APPS) {
    const r = await runOnce(app, i)
    results.push(r)
    console.log(
      `${app.padEnd(8)} run ${i + 1}: total ${r.cpu.totalPct.toFixed(1)}%  busiest ${r.cpu.busiestProcessPct.toFixed(1)}% (${r.cpu.busiestProcessKind})  ` +
        `footprint ${r.mem.footprintEndMB?.toFixed(0)} MB  rss ${r.mem.rssMB.toFixed(0)} MB  fps ${r.frames.fps.toFixed(1)}  p95 ${r.frames.p95FrameMs?.toFixed(1)} ms  ` +
        `>25ms ${r.frames.framesOver25ms}  launch→windows ${r.launch.toWindowsMs} ms  →content ${r.launch.toFirstContentMs ?? '-'} ms`
    )
    await sleep(3000)
  }
}
const med = (xs) => {
  const s = xs.filter((x) => typeof x === 'number' && !Number.isNaN(x)).sort((a, b) => a - b)
  return s.length ? s[Math.floor(s.length / 2)] : null
}
const summary = {}
for (const app of APPS) {
  const rs = results.filter((r) => r.app === app)
  summary[app] = {
    runs: rs.length,
    totalCpuPct: med(rs.map((r) => r.cpu.totalPct)),
    busiestProcessCpuPct: med(rs.map((r) => r.cpu.busiestProcessPct)),
    cpuByKind: Object.fromEntries(Object.keys(rs[0].cpu.byKind).map((k) => [k, med(rs.map((r) => r.cpu.byKind[k] ?? 0))])),
    footprintMB: med(rs.map((r) => r.mem.footprintEndMB)),
    rssMB: med(rs.map((r) => r.mem.rssMB)),
    processes: med(rs.map((r) => r.mem.processes)),
    fps: med(rs.map((r) => r.frames.fps)),
    p50FrameMs: med(rs.map((r) => r.frames.p50FrameMs)),
    p95FrameMs: med(rs.map((r) => r.frames.p95FrameMs)),
    p99FrameMs: med(rs.map((r) => r.frames.p99FrameMs)),
    framesOver25msPer20s: med(rs.map((r) => r.frames.framesOver25ms)),
    launchToWindowsMs: med(rs.map((r) => r.launch.toWindowsMs)),
    launchToFirstContentMs: med(rs.map((r) => r.launch.toFirstContentMs)),
    eventsPerSec: app === 'one' ? med(rs.map((r) => r.frames.eventsPerSec)) : med(rs.map((r) => r.electronSelfReport?.hub?.eventsPerSec)),
    subscriptions: app === 'one' ? med(rs.map((r) => r.frames.subscriptions)) : med(rs.map((r) => r.electronSelfReport?.subscriptions))
  }
}
console.log(`\n=== One vs Electron (median of ${RUNS}) — CPU in % of one core ${LABEL ? `[${LABEL}]` : ''} ===`)
console.log(JSON.stringify(summary, null, 2))
const stamp = new Date().toISOString().replace(/[:.]/g, '-')
const doc = { label: LABEL, env: envArgs, seconds: SECONDS_RUN, warmup: WARMUP_RUN, cores: cpus().length, cpu: cpus()[0]?.model, summary, results }
writeFileSync(join(OUT, `one-vs-electron-${LABEL ? LABEL + '-' : ''}${stamp}.json`), JSON.stringify(doc, null, 2))
writeFileSync(join(OUT, `one-vs-electron-${LABEL ? LABEL + '-' : ''}latest.json`), JSON.stringify(doc, null, 2))

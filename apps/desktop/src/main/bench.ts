import { app, BrowserWindow, ipcMain } from 'electron'
import { mkdirSync, writeFileSync } from 'node:fs'
import { cpus } from 'node:os'
import { join } from 'node:path'
import { SEND } from '@shared/ipc'
import type { PanelSeed, Watchlist } from '@shared/types'
import type { DesktopMarket } from './market'
import type { ServerLink } from './serverLink'
import { store } from './settings'
import type { WindowManager } from './windows'

/**
 * Deterministic load test (TASTY_BENCH=1). Opens a heavy two-window desk on
 * a simulator server (scripts/bench.mjs starts one and pairs via TASTY_DESK_PAIR), samples process metrics and renderer frame stats, writes
 * JSON to TASTY_BENCH_OUT (default ./bench-results) and quits.
 *
 * Env knobs: TASTY_BENCH_SECONDS (default 20), TASTY_BENCH_WARMUP (5),
 * TASTY_MOCK_RATE (updates/sec/symbol), TASTY_BENCH_SYMBOLS (watchlist size),
 * TASTY_SCREENSHOT (dir to save window PNGs at the end).
 */
const EXTRA = ['AMD', 'NFLX', 'JPM', 'XOM', 'BA', 'DIS', 'KO', 'PEP', 'WMT', 'COST', 'INTC', 'CSCO', 'ORCL', 'CRM', 'ADBE', 'PYPL', 'UBER', 'SHOP', 'SQ', 'PLTR']

// Electron's percentCPUUsage is normalized over every core; report % of one core like Activity Monitor.
const CORES = cpus().length

/** Development builds only: the benchmark opens the desk without the app lock. */
export function benchEnabled() {
  return process.env.TASTY_BENCH === '1' && !app.isPackaged
}

/**
 * The benchmark's own pairing, with a simulator, in a fresh profile. It never
 * uses (or replaces) a saved one, which could be a real account.
 */
export async function pairBench(link: Pick<ServerLink, 'connectionStatus' | 'forget'>, pair: () => Promise<boolean>) {
  if (store.server) throw new Error('This profile has a saved pairing. Set TASTY_DESK_HOME to an empty folder.')
  if (!(await pair())) throw new Error('Set TASTY_DESK_PAIR to a pairing link from a simulator server.')
  const { env } = link.connectionStatus()
  if (env === 'mock') return
  link.forget()
  store.flush()
  throw new Error(`The benchmark runs only against the simulator, not ${env}.`)
}

const symbolCount = () => Number(process.env.TASTY_BENCH_SYMBOLS || 150)

/** The list the benchmark shows, uploaded to its fresh server like the lists of an older desktop. */
export function benchLists(): Watchlist[] {
  const base = ['SPY', 'QQQ', 'IWM', 'AAPL', 'MSFT', 'NVDA', 'TSLA', 'AMZN', 'META', 'GOOGL', ...EXTRA]
  const syms = Array.from({ length: symbolCount() }, (_, i) => base[i] ?? `Z${String(i).padStart(3, '0')}X`)
  return [{ name: 'Bench', items: syms.map((s) => ({ symbol: s, instrumentType: 'Equity', streamerSymbol: s })) }]
}

export async function runBench(windows: WindowManager, hub: () => DesktopMarket) {
  const seconds = Number(process.env.TASTY_BENCH_SECONDS || 20)
  const warmup = Number(process.env.TASTY_BENCH_WARMUP || 5)
  const outDir = process.env.TASTY_BENCH_OUT || join(process.cwd(), 'bench-results')

  const w1: PanelSeed[] = [
    { component: 'watchlist', params: { link: 'red', list: 'Bench' } },
    { component: 'chain', params: { link: 'none', symbol: 'SPY', window: 40 } },
    { component: 'chart', params: { link: 'none', symbol: 'SPY', streamer: 'SPY', period: '1m' } },
    { component: 'timesales', params: { link: 'none', symbol: 'SPY', streamer: 'SPY' } }
  ]
  const w2: PanelSeed[] = [
    { component: 'chain', params: { link: 'none', symbol: 'QQQ', window: 40 } },
    { component: 'chart', params: { link: 'none', symbol: 'QQQ', streamer: 'QQQ', period: '5m' } },
    { component: 'positions', params: { link: 'red' } },
    { component: 'orders', params: { link: 'red' } },
    { component: 'ticket', params: { link: 'red' } }
  ]
  const a = windows.create({ id: 'bench1', bounds: { x: 0, y: 30, width: 1600, height: 1000 } }, w1)
  const b = windows.create({ id: 'bench2', bounds: { x: 60, y: 80, width: 1600, height: 1000 } }, w2)
  for (const [i, w] of [a, b].entries()) {
    w.webContents.on('console-message', (e) => {
      if (e.level === 'error' || e.level === 'warning') console.log(`[renderer ${i + 1} ${e.level}] ${e.message}`)
    })
    w.webContents.on('render-process-gone', (_e, d) => console.log(`[renderer ${i + 1} gone] ${d.reason}`))
  }

  const renderer = new Map<number, { fps: number; longTasks: number; patchApplyMs: number }[]>()
  ipcMain.on(SEND.rendererPerf, (e, s) => {
    if (!renderer.has(e.sender.id)) renderer.set(e.sender.id, [])
    renderer.get(e.sender.id)!.push(s)
  })

  await new Promise((r) => setTimeout(r, warmup * 1000))
  renderer.clear()
  app.getAppMetrics() // prime CPU counters

  const samples: { t: number; procs: { type: string; pid: number; cpu: number; memMB: number }[]; hub: DesktopMarket['stats'] }[] = []
  for (let i = 0; i < seconds; i++) {
    await new Promise((r) => setTimeout(r, 1000))
    samples.push({
      t: i + 1,
      procs: app.getAppMetrics().map((m) => ({ type: m.type, pid: m.pid, cpu: m.cpu.percentCPUUsage * CORES, memMB: m.memory.workingSetSize / 1024 })),
      hub: { ...hub().stats }
    })
  }

  const avg = (xs: number[]) => (xs.length ? xs.reduce((x, y) => x + y, 0) / xs.length : 0)
  const byType = (type: string) => samples.map((s) => s.procs.filter((p) => p.type === type))
  const sumCpu = (rows: { cpu: number }[][]) => avg(rows.map((r) => r.reduce((x, p) => x + p.cpu, 0)))
  const sumMem = (rows: { memMB: number }[][]) => avg(rows.map((r) => r.reduce((x, p) => x + p.memMB, 0)))
  const rend = [...renderer.values()].flat()
  const summary = {
    seconds,
    mockRate: Number(process.env.TASTY_MOCK_RATE || 3),
    watchlistSymbols: symbolCount(),
    subscriptions: hub().subscriptionCount,
    cpu: {
      main: sumCpu(byType('Browser')),
      renderers: sumCpu(byType('Tab')),
      gpu: sumCpu(byType('GPU')),
      total: avg(samples.map((s) => s.procs.reduce((x, p) => x + p.cpu, 0)))
    },
    memMB: {
      main: sumMem(byType('Browser')),
      renderers: sumMem(byType('Tab')),
      gpu: sumMem(byType('GPU')),
      total: avg(samples.map((s) => s.procs.reduce((x, p) => x + p.memMB, 0)))
    },
    /** busiest single renderer, % of one core: the number that decides whether the UI feels sluggish */
    maxRendererCpu: avg(samples.map((s) => Math.max(0, ...s.procs.filter((p) => p.type === 'Tab').map((p) => p.cpu)))),
    renderer: {
      fps: avg(rend.map((r) => r.fps)),
      minFps: rend.length ? Math.min(...rend.map((r) => r.fps)) : 0,
      longTasksPer2s: avg(rend.map((r) => r.longTasks)),
      patchApplyMsPerSec: avg(rend.map((r) => r.patchApplyMs))
    },
    hub: {
      eventsPerSec: avg(samples.map((s) => s.hub.ticksPerSec)),
      patchesPerSec: avg(samples.map((s) => s.hub.patchesPerSec)),
      dxlinkMsgsPerSec: avg(samples.map((s) => s.hub.dxlinkMsgsPerSec))
    }
  }

  mkdirSync(outDir, { recursive: true })
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  writeFileSync(join(outDir, `bench-${stamp}.json`), JSON.stringify({ summary, samples }, null, 2))
  writeFileSync(join(outDir, 'latest.json'), JSON.stringify(summary, null, 2))
  console.log('BENCH_RESULT ' + JSON.stringify(summary))

  if (process.env.TASTY_SCREENSHOT) {
    mkdirSync(process.env.TASTY_SCREENSHOT, { recursive: true })
    for (const [i, w] of [a, b].entries()) {
      if (w.isDestroyed()) continue
      const img = await w.webContents.capturePage()
      writeFileSync(join(process.env.TASTY_SCREENSHOT, `window-${i + 1}.png`), img.toPNG())
    }
  }
  for (const w of BrowserWindow.getAllWindows()) w.destroy()
  app.exit(0)
}

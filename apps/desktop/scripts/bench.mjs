#!/usr/bin/env node
// Deterministic simulator load test.
// Usage: node scripts/bench.mjs [--no-build] [--runs 3] [--seconds 20] [--warmup 5] [--rate 10] [--symbols 150] [--screenshot dir]
// CPU numbers are % of ONE core (Activity Monitor style). Lower is better.
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import electron from 'electron'
import { startSimServer } from './sim-server.mjs'

const args = process.argv.slice(2)
const opt = (name, def) => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 ? args[i + 1] : def
}
const root = resolve(import.meta.dirname, '..')
if (!args.includes('--no-build')) {
  const b = spawnSync('npx', ['electron-vite', 'build'], { cwd: root, stdio: ['ignore', 'ignore', 'inherit'] })
  if (b.status !== 0) process.exit(b.status ?? 1)
}

async function runOnce(i) {
  // The desktop is a thin client: run a simulator server at the requested tick rate.
  const server = await startSimServer({ env: { TASTY_MOCK_RATE: opt('rate', '10') } })
  const pairing = server.pair('read,preview')
  return new Promise((done) => {
    const home = mkdtempSync(join(tmpdir(), 'tasty-bench-'))
    const env = {
      ...process.env,
      TASTY_BENCH: '1',
      TASTY_DESK_PAIR: pairing.link,
      TASTY_DESK_HOME: home,
      TASTY_BENCH_SECONDS: opt('seconds', '20'),
      TASTY_BENCH_WARMUP: opt('warmup', '5'),
      TASTY_MOCK_RATE: opt('rate', '10'),
      TASTY_BENCH_SYMBOLS: opt('symbols', '150'),
      TASTY_BENCH_OUT: resolve(root, opt('out', 'bench-results'))
    }
    // If set (e.g. by a parent Electron tool), Electron would run as plain Node and never open windows.
    delete env.ELECTRON_RUN_AS_NODE
    if (opt('screenshot') && i === 0) env.TASTY_SCREENSHOT = resolve(opt('screenshot'))
    const child = spawn(electron, [root], { env, stdio: ['ignore', 'pipe', 'inherit'] })
    let result = null
    child.stdout.on('data', (d) => {
      for (const line of String(d).split('\n')) {
        if (line.startsWith('BENCH_RESULT ')) result = JSON.parse(line.slice(13))
        else if (line.trim()) process.stdout.write(line + '\n')
      }
    })
    child.on('exit', () => {
      rmSync(home, { recursive: true, force: true })
      void server.stop().then(() => done(result))
    })
  })
}

const runs = Number(opt('runs', '1'))
const results = []
for (let i = 0; i < runs; i++) {
  const r = await runOnce(i)
  if (!r) {
    console.error('bench run failed')
    process.exit(1)
  }
  results.push(r)
  console.log(`run ${i + 1}: maxRenderer ${r.maxRendererCpu.toFixed(1)}%  renderers ${r.cpu.renderers.toFixed(1)}%  main ${r.cpu.main.toFixed(1)}%  gpu ${r.cpu.gpu.toFixed(1)}%  mem ${r.memMB.total.toFixed(0)}MB`)
}
const med = (f) => {
  const xs = results.map(f).sort((a, b) => a - b)
  return xs[Math.floor(xs.length / 2)]
}
const r = results[0]
console.log('\n=== Tasty Desk bench (median of ' + runs + ') — CPU is % of one core ===')
console.log(`load: ${r.watchlistSymbols} watchlist syms, 2 chains ±40, ${r.subscriptions} feed subs, mock rate ${r.mockRate}/s/sym, ${med((x) => x.hub.eventsPerSec).toFixed(0)} events/s`)
console.log(`SCORE maxRendererCpu=${med((x) => x.maxRendererCpu).toFixed(1)} renderersCpu=${med((x) => x.cpu.renderers).toFixed(1)} mainCpu=${med((x) => x.cpu.main).toFixed(1)} gpuCpu=${med((x) => x.cpu.gpu).toFixed(1)} totalCpu=${med((x) => x.cpu.total).toFixed(1)} totalMemMB=${med((x) => x.memMB.total).toFixed(0)} rendererMemMB=${med((x) => x.memMB.renderers).toFixed(0)} longTasksPer2s=${med((x) => x.renderer.longTasksPer2s).toFixed(2)}`)

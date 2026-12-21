#!/usr/bin/env node
// Startup timing against a local simulator server.
// Usage: node scripts/startup.mjs [--no-build] [--runs 5] [--main path/to/out/main/index.js]
//
// Pairs once, then launches the app N times with the same profile (so the
// startup cache from the previous session is there) and reports, from the
// main process's creation time:
//   first content  the restored desk is on screen (panels mounted, painted)
//   live quotes    a quote from the server reached the window (not the cache)
//   wake → live    powerMonitor 'resume' to the first quote batch after reconnecting
// The window-side probe works for older builds too (--main), which have no
// in-app marks; their "live quotes" is the first number in the watchlist.
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { _electron as electron } from '@playwright/test'
import { startSimServer } from './sim-server.mjs'

const args = process.argv.slice(2)
const opt = (name, def) => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 ? args[i + 1] : def
}
const root = resolve(import.meta.dirname, '..')
const main = resolve(opt('main', join(root, 'out/main/index.js')))
if (!args.includes('--no-build') && !args.includes('--main')) {
  const b = spawnSync('npx', ['electron-vite', 'build'], { cwd: root, stdio: ['ignore', 'ignore', 'inherit'] })
  if (b.status !== 0) process.exit(b.status ?? 1)
}
const runs = Number(opt('runs', '5'))

const env = {}
for (const [k, v] of Object.entries(process.env)) if (v !== undefined && k !== 'ELECTRON_RUN_AS_NODE') env[k] = v

async function start(home, extra = {}) {
  const app = await electron.launch({
    args: [main],
    cwd: resolve(main, '../../..'),
    env: { ...env, TASTY_DESK_HOME: home, TASTY_DESK_TEST_HOOKS: '1', TASTY_DESK_TEST_AUTH: 'allow', ...extra }
  })
  const page = await app.firstWindow()
  return { app, page }
}

const LIVE_ROW = (sel) => {
  const td = document.querySelector('[data-panel="watchlist"] tbody tr td.num')
  const txt = td ? (td.textContent ?? '') : (document.querySelector('[data-panel="watchlist"] canvas.grid-canvas')?.__grid?.getRow(0)?.last ?? '')
  return /\d/.test(txt) && (!sel || !document.querySelector('.app.stale')) ? Date.now() : 0
}

const server = await startSimServer()
const home = mkdtempSync(join(tmpdir(), 'tasty-startup-'))
const results = []
try {
  // Pair and let one session write its cache.
  {
    const { app, page } = await start(home, { TASTY_DESK_PAIR: server.pair('all').link })
    await page.waitForFunction(LIVE_ROW, false, { timeout: 30_000 })
    await page.waitForTimeout(1500)
    await app.close()
  }
  for (let i = 0; i < runs; i++) {
    const { app, page } = await start(home)
    const launchedAt = await app.evaluate(() => process.getCreationTime?.() ?? 0)
    const hasMarks = await app.evaluate(() => !!globalThis.__tastyTest)
    const seenContent = await (await page.waitForFunction(() => (document.querySelector('[data-panel]') ? Date.now() : 0), null, { timeout: 30_000, polling: 'raf' })).jsonValue()
    const seenLive = await (await page.waitForFunction(LIVE_ROW, hasMarks, { timeout: 30_000, polling: 'raf' })).jsonValue()
    let marks = {}
    let wake
    if (hasMarks) {
      await page.waitForTimeout(500)
      marks = (await app.evaluate(() => globalThis.__tastyTest.startup())).marks
      // Wake from sleep: the socket is re-made and subscriptions replayed. Each wake
      // is a new device auth, and the server allows 20 a minute per IP: sample
      // only the first runs.
      const samples = []
      for (let k = 0; k < (i < 2 ? 3 : 0); k++) {
        await app.evaluate(() => {
          delete globalThis.__tastyTest.startup().marks['resume-live']
          globalThis.__tastyTest.resume()
        })
        for (let w = 0; w < 100; w++) {
          const m = (await app.evaluate(() => globalThis.__tastyTest.startup())).marks
          if (m['resume-live']) {
            samples.push(m['resume-live'] - m.resume)
            break
          }
          await new Promise((r) => setTimeout(r, 20))
        }
        await new Promise((r) => setTimeout(r, 500))
      }
      wake = samples.sort((a, b) => a - b)[Math.floor(samples.length / 2)]
    }
    const ms = (t) => Math.round(t - launchedAt)
    const r = {
      firstContent: ms(marks['first-content'] ?? seenContent),
      firstContentProbe: ms(seenContent),
      liveQuotes: ms(marks['first-live-quote'] ?? seenLive),
      liveQuotesProbe: ms(seenLive),
      wake
    }
    results.push(r)
    console.log(`run ${i + 1}: first content ${r.firstContent} ms (probe ${r.firstContentProbe}) · live quotes ${r.liveQuotes} ms (probe ${r.liveQuotesProbe})${wake !== undefined ? ` · wake → live ${wake} ms` : ''}`)
    await app.close()
  }
} finally {
  await server.stop()
  rmSync(home, { recursive: true, force: true })
}
const med = (f) => {
  const xs = results.map(f).filter((x) => x !== undefined).sort((a, b) => a - b)
  return xs.length ? xs[Math.floor(xs.length / 2)] : undefined
}
console.log(`\n=== startup (median of ${runs}, warm, simulator on localhost) ===`)
console.log(`STARTUP firstContentMs=${med((r) => r.firstContent)} liveQuotesMs=${med((r) => r.liveQuotes)} wakeToLiveMs=${med((r) => r.wake) ?? 'n/a'} (probe: firstContent=${med((r) => r.firstContentProbe)} live=${med((r) => r.liveQuotesProbe)})`)

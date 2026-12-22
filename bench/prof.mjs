// usage: node prof.mjs <apps/desktop dir> <seconds> <tag>
import { spawn } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
const root = resolve(process.argv[2]), secs = Number(process.argv[3]), tag = process.argv[4]
const electron = createRequire(join(root, 'package.json'))('electron')
const { startSimServer } = await import(pathToFileURL(join(root, 'scripts/sim-server.mjs')))
const server = await startSimServer({ env: { TASTY_MOCK_RATE: '10' } })
const pairing = server.pair('read,preview')
const tmp = process.env.TMPDIR || '/tmp'
const port = 9333 + Math.floor(Math.random() * 500)
const env = { ...process.env, TASTY_BENCH: '1', TASTY_DESK_PAIR: pairing.link, TASTY_DESK_HOME: mkdtempSync(join(tmp, 'prof-')), TASTY_BENCH_SECONDS: String(secs + 60), TASTY_BENCH_WARMUP: '5', TASTY_MOCK_RATE: '10', TASTY_BENCH_SYMBOLS: '150', TASTY_BENCH_OUT: join(tmp, 'prof-out') }
delete env.ELECTRON_RUN_AS_NODE
const child = spawn(electron, [`--remote-debugging-port=${port}`, '--no-sandbox', root], { env, stdio: 'inherit' })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let pages = []
for (let k = 0; k < 160 && pages.length < 2; k++) { await sleep(500); try { pages = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).filter((p) => p.type === 'page') } catch {} }
await sleep(7000)
console.log('pages', pages.length)
await Promise.all(pages.map(async (p, i) => {
  const ws = new WebSocket(p.webSocketDebuggerUrl)
  await new Promise((r) => (ws.onopen = r))
  let id = 0; const wait = new Map()
  ws.onmessage = (m) => { const d = JSON.parse(m.data); wait.get(d.id)?.(d.result); }
  const send = (method, params) => new Promise((r) => { wait.set(++id, r); ws.send(JSON.stringify({ id, method, params })) })
  await send('Profiler.enable'); await send('Profiler.setSamplingInterval', { interval: 200 })
  const info = await send('Runtime.evaluate', { returnByValue: true, expression: `[...document.querySelectorAll('canvas')].filter(c=>c.__grid).map(c=>[c.clientWidth,c.clientHeight,JSON.stringify(c.__grid.columns?.())])` })
  await send('Profiler.start'); await sleep(secs * 1000)
  const { profile } = await send('Profiler.stop')
  writeFileSync(join(tmp, `${tag}-${i}.cpuprofile`), JSON.stringify(profile))
  const by = new Map(), nodes = new Map(profile.nodes.map((n) => [n.id, n]))
  const parent = new Map(); for (const n of profile.nodes) for (const c of n.children ?? []) parent.set(c, n.id)
  const self = new Map(); profile.samples.forEach((s, k) => self.set(s, (self.get(s) ?? 0) + (profile.timeDeltas[k] ?? 0)))
  const incl = new Map()
  const name = (n) => `${n.callFrame.functionName || '(anon)'}:${n.callFrame.lineNumber + 1}`
  for (const [nid, t] of self) {
    const nm = name(nodes.get(nid)); by.set(nm, (by.get(nm) ?? 0) + t)
    const seen = new Set(); for (let x = nid; x; x = parent.get(x)) { const m = name(nodes.get(x)); if (!seen.has(m)) { seen.add(m); incl.set(m, (incl.get(m) ?? 0) + t) } }
  }
  const f = (m, k) => [...m].sort((a, b) => b[1] - a[1]).slice(0, k).map(([n, t]) => `${(t / secs / 10000).toFixed(2)}% ${n}`).join('\n  ')
  console.log(`#### ${tag} window ${i} ${JSON.stringify(info?.result?.value)}\nSELF\n  ${f(by, 16)}\nTOTAL\n  ${f(incl, 24)}`)
  ws.close()
}))
child.kill(); await server.stop(); process.exit(0)

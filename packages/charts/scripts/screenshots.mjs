// Screenshots of the demo for visual review, plus an in-browser render benchmark.
// Usage: pnpm screenshots   (builds the demo into dist-demo/ first)
//        node scripts/screenshots.mjs [--no-bench]
import { createServer } from 'node:http'
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { extname, join, resolve } from 'node:path'
import { chromium } from 'playwright'

const root = resolve(import.meta.dirname, '..')
const dist = join(root, 'dist-demo')
const docs = join(root, 'docs')
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' }

const server = createServer(async (req, res) => {
  const path = new URL(req.url ?? '/', 'http://x').pathname
  try {
    const body = await readFile(join(dist, path === '/' ? 'index.html' : path))
    res.writeHead(200, { 'content-type': types[extname(path)] ?? 'text/html' })
    res.end(body)
  } catch {
    res.writeHead(404)
    res.end()
  }
}).listen(0, '127.0.0.1')
await new Promise((r) => server.once('listening', r))
const base = `http://127.0.0.1:${server.address().port}/`

const scenes = [
  { name: 'overview', width: 1440, height: 900, scale: 2 },
  { name: 'trend', width: 1440, height: 900, scale: 2 },
  { name: 'compare', width: 1280, height: 760, scale: 2 },
  { name: 'mobile', width: 390, height: 760, scale: 3 }
]

await mkdir(docs, { recursive: true })
// PW_CHROMIUM: use another Chromium build (e.g. one already in ~/Library/Caches/ms-playwright)
const browser = await chromium.launch(process.env.PW_CHROMIUM ? { executablePath: process.env.PW_CHROMIUM } : {})
try {
  for (const s of scenes) {
    const page = await browser.newPage({ viewport: { width: s.width, height: s.height }, deviceScaleFactor: s.scale })
    const errors = []
    page.on('pageerror', (e) => errors.push(e.message))
    await page.goto(`${base}?scene=${s.name}`)
    await page.waitForFunction(() => window.__demo?.ready)
    await page.waitForTimeout(400)
    const file = join(docs, `${s.name}.png`)
    await page.screenshot({ path: file })
    console.log(`${s.name}: ${file}${errors.length ? '  errors: ' + errors.join('; ') : ''}`)
    if (errors.length) process.exitCode = 1
    await page.close()
  }
  if (!process.argv.includes('--no-bench')) {
    const page = await browser.newPage({ viewport: { width: 2560, height: 1300 }, deviceScaleFactor: 2 })
    await page.goto(base)
    await page.waitForFunction(() => window.__demo?.ready)
    const result = await page.evaluate(() => window.__demo.bench(5000, 120))
    result.viewport = '2560x1300 @2x (Chromium, Playwright headless)'
    console.log('browser bench (ms/frame):', result)
    await writeFile(join(docs, 'bench-browser.json'), JSON.stringify(result, null, 2) + '\n')
    await page.close()
  }
} finally {
  await browser.close()
  server.close()
}

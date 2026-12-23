import { test } from '@playwright/test'
import { expect } from '@playwright/test'
import { expectConnected, launch, panel, pickSymbol, type Launched } from './app'
let a: Launched
test.afterEach(async () => { await a?.close() })
test('diag', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  const cdp = await page.context().newCDPSession(page)
  const rate = Number(process.env.RATE ?? 1)
  if (rate > 1) await cdp.send('Emulation.setCPUThrottlingRate', { rate })
  await page.evaluate(() => {
    const w = window as any
    w.__log = []
    const g = () => { const c = document.querySelector('[data-panel="chain"] canvas.grid-canvas') as any; if (!c?.__grid) return null; const l = c.__grid.levels(); const b = c.getBoundingClientRect(); return { atm: l.atm, still: c.__grid.still(), drawn: c.__grid.drawn(l.atm, 'cAsk'), pt: c.__grid.cellPoint(l.atm, 'cAsk'), vis: c.__grid.visibleRows(), top: b.top, h: b.height, w: b.width, n: c.__grid.rowCount(), focus: document.hasFocus(), ticket: (document.querySelector('[data-panel="ticket"] .legs') as any)?.innerText.slice(0, 22), under: document.elementFromPoint(b.left + 78, b.top + 230)?.className } }
    for (const k of ['pointermove', 'pointerdown', 'pointerup', 'mousedown', 'click', 'blur', 'pointercancel', 'scroll'])
      window.addEventListener(k, (e: any) => w.__log.push([Math.round(performance.now() * 10) / 10, k, e.target === window ? 'WINDOW' : (e.target?.className ?? '') + '', e.clientX, e.clientY, JSON.stringify(g())]), true)
    const f = () => { w.__log.push([Math.round(performance.now() * 10) / 10, 'raf', JSON.stringify(g())]); requestAnimationFrame(f) }
    requestAnimationFrame(f)
  })
  await page.locator('.dv-actions button[title="Add panel"]').first().click()
  await page.locator('.add-menu').getByText('Option Chain').click()
  const chain = panel(page, 'chain')
  await pickSymbol(chain, 'SPY')
  const canvas = chain.locator('canvas.grid-canvas')
  await expect.poll(() => canvas.evaluate((el: any) => el.__grid?.getRow(3)?.cAsk ?? '')).toMatch(/\d/)
  const box = (await canvas.boundingBox())!
  const pt = (await canvas.evaluate((el: any) => el.__grid.cellPoint(el.__grid.levels().atm, 'cAsk'))) as any
  await page.mouse.click(box.x + pt.x, box.y + pt.y)
  const legs = panel(page, 'ticket').locator('.legs')
  const ok = await expect(legs).toContainText(/SPY .*C/, { timeout: 3000 }).then(() => true, () => false)
  const log = (await page.evaluate(() => (window as any).__log)) as any[]
  const i = log.findIndex((l) => l[1] === 'pointerdown' && l[2].includes('grid-canvas'))
  console.log('RESULT', ok ? 'ok' : 'LOST', JSON.stringify(box), JSON.stringify(pt), (await legs.innerText()).slice(0, 40).replace(/\n/g, ' '))
  if (!ok || process.env.SHOW) for (const l of log.slice(Math.max(0, (i < 0 ? log.length - 200 : i) - 10), (i < 0 ? log.length : i) + 14)) console.log('  ', l.join(' '))
})

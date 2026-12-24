import { expect, test, type Locator, type Page } from '@playwright/test'
import { expectConnected, launch, panel, type Launched } from './app'

// one app; each test goes on where the last one stopped
test.describe.configure({ mode: 'serial' })

let a: Launched
test.beforeAll(async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  // A slow start shows the pairing dialog before the automatic pairing is done.
  const cancel = page.locator('.modal').getByRole('button', { name: 'Cancel' })
  if (await cancel.isVisible()) await cancel.click()
  // Remember every WebGL context the window makes.
  await page.evaluate(() => {
    const made: WebGL2RenderingContext[] = ((window as any).__gl = [])
    const real = HTMLCanvasElement.prototype.getContext as any
    HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, type: string, ...rest: unknown[]) {
      const c = real.call(this, type, ...rest)
      if (type === 'webgl2' && c && !made.includes(c)) made.push(c)
      return c
    } as any
  })
})
test.afterAll(async () => a?.close())

async function addSurface(page: Page, group = 0) {
  await page.locator('.dv-actions button[title="Add panel"]').nth(group).click()
  await page.locator('.add-menu').getByText('Vol Surface').click()
}
const link = (page: Page, option: boolean) =>
  page.evaluate(async (option) => {
    const t = (window as any).tasty
    const u = await t.resolve('AAPL')
    let to = u
    if (option) {
      const s = (await t.chain(u)).expirations[2].strikes[10]
      to = { symbol: s.call, instrumentType: 'Equity Option', streamerSymbol: s.callStreamer }
    }
    for (const c of ['red', 'green', 'blue', 'yellow', 'purple']) t.setLink(c, to)
  }, option)
const field = (scope: Locator, name: string) => scope.locator(`[data-testid="vol-readout"] [data-field="${name}"]`)
const frames = (canvas: Locator) => canvas.evaluate((c: any) => c.__stage.frames as number)
/** What is on the canvas, to tell one picture from another. */
const picture = (canvas: Locator) => canvas.evaluate((c) => (c as HTMLCanvasElement).toDataURL())
const liveContexts = (page: Page) => page.evaluate(() => (window as any).__gl.filter((g: WebGL2RenderingContext) => !g.isContextLost()).length as number)

test('Vol Surface follows a linked option to its underlying', async () => {
  const { page } = a
  await addSurface(page)
  const surface = panel(page, 'surface')
  await expect(surface).toBeVisible()
  // the default link group of a new panel, set to an option as the watchlist does
  await link(page, true)
  await expect(page.locator('.dv-tab', { hasText: 'Vol Surface · AAPL' })).toBeVisible()
  await expect(field(surface, 'iv')).toContainText(/\d+\.\d/, { timeout: 30_000 })
})

test('rotates the surface, reads a point, and keeps one selection across the views', async () => {
  const { page } = a
  const surface = panel(page, 'surface')
  const canvas = surface.locator('.vs-main canvas')
  const box = (await canvas.boundingBox())!
  const centre = { x: box.x + box.width / 2, y: box.y + box.height / 2 }

  // drag to rotate, wheel to zoom, Reset to come back
  const pose = () => canvas.evaluate((c: any) => ({ ...c.__stage.current.pose }) as { yaw: number; pitch: number; zoom: number })
  const start = await pose()
  const before = await picture(canvas)
  await page.mouse.move(centre.x, centre.y)
  await page.mouse.down()
  await page.mouse.move(centre.x + 90, centre.y + 30, { steps: 6 })
  await page.mouse.up()
  const turned = await pose()
  expect(turned.yaw - start.yaw).toBeGreaterThan(0.3)
  expect(turned.pitch).toBeGreaterThan(start.pitch)
  await expect.poll(() => picture(canvas)).not.toBe(before)
  await page.mouse.wheel(0, -300)
  await expect.poll(async () => (await pose()).zoom).toBeGreaterThan(1.2)
  await surface.getByRole('button', { name: 'Reset' }).click()
  expect(await pose()).toEqual(start)
  // the pointer picks from the picture last drawn, so a point is chosen only once the reset one is there
  await expect.poll(() => canvas.evaluate((c: any) => c.__stage.dirty as boolean)).toBe(false)

  // the readout gives the exact figures of the quote under the pointer, and a click selects it
  let target: { x: number; y: number; strike: number } | undefined
  await expect(async () => {
    target = await canvas.evaluate((c: any) => {
      const { model, current } = c.__stage
      const s = model.selected()
      for (let y = c.clientHeight * 0.3; y < c.clientHeight * 0.8; y += 4)
        for (let x = c.clientWidth * 0.25; x < c.clientWidth * 0.75; x += 4) {
          const p = current.pick(x, y)
          if (p?.strike === undefined || p.key === s.slice.key || p.strike === s.point.strike) continue
          // well inside its reach, so a live update in between does not matter
          const same = [[-5, 0], [5, 0], [0, -5], [0, 5]].every(([dx, dy]) => {
            const q = current.pick(x + dx, y + dy)
            return q?.key === p.key && q?.strike === p.strike
          })
          if (same) return { x, y, strike: p.strike as number }
        }
    })
    await page.mouse.move(box.x + target!.x, box.y + target!.y)
    await expect(surface.locator('.vs-read.hover [data-field="strike"]')).toHaveText(String(target!.strike), { timeout: 1000 })
  }).toPass({ timeout: 15_000 })
  await page.mouse.click(box.x + target!.x, box.y + target!.y)
  await page.mouse.move(box.x + 3, box.y + 3)
  await expect(surface.locator('.vs-read.sel')).toBeVisible()
  await expect(field(surface, 'strike')).toHaveText(String(target!.strike))
  const expiry = await field(surface, 'expiry').innerText()

  const seen = new Set<string>()
  for (const view of ['Smile', 'Term', 'Skew', 'Heatmap', 'Surface']) {
    await surface.getByRole('button', { name: view, exact: true }).click()
    await expect.poll(() => frames(canvas)).toBeGreaterThan(0)
    seen.add(await picture(canvas))
    await expect(field(surface, 'strike')).toHaveText(String(target!.strike))
    expect(await field(surface, 'expiry').innerText()).toBe(expiry)
  }
  expect(seen.size).toBe(5)
})

test('a slip across two expiration labels in the heatmap leaves the selection alone', async () => {
  const { page } = a
  const surface = panel(page, 'surface')
  await surface.getByRole('button', { name: 'Heatmap' }).click()
  const canvas = surface.locator('.vs-main canvas')
  await expect.poll(() => frames(canvas)).toBeGreaterThan(0)
  const { x, y, selected } = await canvas.evaluate((el: any) => {
    const { model, current } = el.__stage
    const selected = model.selected().slice.key
    const row = current.rows.find((r: any, i: number) => i > 0 && r.s.key !== selected)
    const box = el.getBoundingClientRect()
    return { x: box.left + 12, y: box.top + row.y0, selected }
  })
  await page.mouse.move(x, y - 1)
  await page.mouse.down()
  await page.mouse.move(x, y + 1)
  await page.mouse.up()
  expect(await canvas.evaluate((el: any) => el.__stage.model.selected().slice.key)).toBe(selected)
  await surface.getByRole('button', { name: 'Surface' }).click()
})

test('the line under the graph is whole in every view, however narrow the panel', async () => {
  const { page } = a
  const surface = panel(page, 'surface')
  const box = surface.locator('.panel').first()
  for (const view of ['Smile', 'Term', 'Skew', 'Heatmap', 'Surface']) {
    await surface.getByRole('button', { name: view, exact: true }).click()
    for (const width of [250, 300, 340, 420, 560]) {
      const cut = await box.evaluate(async (el: HTMLElement, width) => {
        el.style.width = `${width}px`
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
        const foot = el.querySelector('.vs-foot')!
        const f = foot.getBoundingClientRect()
        const out = [...foot.children].filter((c) => c.getClientRects().length).filter((c) => { const r = c.getBoundingClientRect(); return r.right > f.right + 0.5 || r.bottom > f.bottom + 0.5 })
        return { shown: f.height > 0, out: out.map((c) => c.textContent) }
      }, width)
      expect(cut, `${view} at ${width}`).toEqual({ shown: true, out: [] })
    }
  }
  await box.evaluate((el: HTMLElement) => (el.style.width = ''))
})

test('no IV label is cut at the edge, at any size of the panel, turned or zoomed', async () => {
  test.slow()
  const { page } = a
  const surface = panel(page, 'surface')
  const canvas = surface.locator('.vs-main canvas')
  let named = 0
  for (const view of ['Smile', 'Term', 'Skew', 'Heatmap', 'Surface']) {
    await surface.getByRole('button', { name: view, exact: true }).click()
    await expect.poll(() => frames(canvas)).toBeGreaterThan(0)
    const { cut, whole } = await surface.locator('.panel').first().evaluate(async (panel: HTMLElement, turns) => {
      const c = panel.querySelector('.vs-main canvas') as any
      const ctx = c.getContext('2d') as CanvasRenderingContext2D
      const cut = new Set<string>()
      let whole = 0
      let turn = ''
      ctx.fillText = function (s: string, x: number, y: number) {
        const w = this.measureText(s).width
        const l = this.textAlign === 'center' ? x - w / 2 : this.textAlign === 'right' ? x - w : x
        const { w: W, h: H } = c.__stage
        // a label is in the picture, whole, or not in it at all
        if (/%$|^IV/.test(s) && l < W && l + w > 0 && y > -5 && y < H + 5) {
          if (l < 0 || l + w > W || y < 4 || y > H - 4) cut.add(`${W}x${H}${turn}: ${s}`)
          else whole++
        }
        CanvasRenderingContext2D.prototype.fillText.call(this, s, x, y)
      }
      const was = c.__stage.current.pose
      for (const [yaw, zoom] of turns)
        for (let w = 160; w <= innerWidth; w += 48)
          for (const h of [120, 200, 300, 440, innerHeight]) {
            if (yaw !== undefined) c.__stage.current.pose = { ...was, yaw, zoom }
            panel.style.cssText = `position:fixed;left:0;top:0;z-index:1500;width:${w}px;height:${h}px`
            for (let i = 0; i < 2; i++) await new Promise((done) => requestAnimationFrame(done))
            if (yaw !== undefined) turn = ` yaw ${yaw} zoom ${zoom}`
          }
      if (was) c.__stage.current.pose = was
      delete (ctx as any).fillText
      panel.style.cssText = ''
      return { cut: [...cut], whole }
    }, view === 'Surface' ? [[-0.62, 1], [0.8, 1], [2.4, 1], [-2.2, 1], [-0.62, 2.2]] : [[undefined, undefined]])
    expect(cut, view).toEqual([])
    named += whole
  }
  expect(named).toBeGreaterThan(200)
})

test('draws only while it is seen, shares one WebGL context and gives it back', async () => {
  const { page } = a
  const canvas = panel(page, 'surface').locator('.vs-main canvas')
  // nothing moves: only the live updates draw (one every 3 s)
  const idle = await frames(canvas)
  await page.waitForTimeout(3500)
  expect((await frames(canvas)) - idle).toBeLessThanOrEqual(3)

  // behind another tab it draws nothing, though updates keep coming
  const stage = await canvas.evaluateHandle((c: any) => c.__stage)
  const tab = page.locator('.dv-tab', { hasText: 'Vol Surface' })
  await page.locator('.dv-groupview', { has: tab }).locator('.dv-tab').first().click()
  await expect(canvas).toBeHidden()
  const [hidden, version] = await stage.evaluate((s: any) => [s.frames, s.model.dataVersion])
  await expect.poll(() => stage.evaluate((s: any) => s.model.dataVersion), { timeout: 20_000 }).toBeGreaterThan(version)
  expect(await stage.evaluate((s: any) => s.frames)).toBe(hidden)
  await tab.click()
  await expect.poll(() => stage.evaluate((s: any) => s.frames)).toBeGreaterThan(hidden)

  // Hiding the entire Electron window should also suspend painting while data keeps arriving.
  const win = await a.app.browserWindow(page)
  await win.evaluate((w) => w.hide())
  const [before, data] = await stage.evaluate((s: any) => [s.frames, s.model.dataVersion])
  try {
    await expect.poll(() => stage.evaluate((s: any) => s.model.dataVersion), { timeout: 20_000 }).toBeGreaterThan(data)
    expect(await stage.evaluate((s: any) => s.frames)).toBe(before)
  } finally {
    await win.evaluate((w) => w.show())
  }
  await expect.poll(() => stage.evaluate((s: any) => s.frames)).toBeGreaterThan(before)

  const groups = await page.locator('.dv-actions button[title="Add panel"]').count()
  for (let i = 1; i < Math.min(4, groups); i++) await addSurface(page, i)
  await expect(tab).toHaveCount(Math.min(4, groups))
  await expect.poll(() => page.locator('[data-panel="surface"] .vs-main canvas').evaluateAll((all) => all.length > 1 && all.every((c: any) => c.__stage.frames > 0)), { timeout: 30_000 }).toBe(true)
  expect(await liveContexts(page)).toBe(1)

  while (await tab.count()) {
    const n = await tab.count()
    await tab.first().hover()
    await tab.first().locator('.dv-default-tab-action').click()
    await expect(tab).toHaveCount(n - 1)
  }
  await expect.poll(() => liveContexts(page)).toBe(0)
})

test('draws every view in the low default dock, and calls nothing live while the server is away', async () => {
  const { page, server } = a
  await page.locator('.dv-groupview:has([data-panel=positions]) button[title="Add panel"]').click()
  await page.locator('.add-menu').getByText('Vol Surface').click()
  await link(page, false)
  const surface = panel(page, 'surface')
  await expect(field(surface, 'iv')).toContainText(/\d+\.\d/, { timeout: 30_000 })
  // the dock as it is: about 500 x 280 on the default desk, 340 wide on a 1024 px screen
  const canvas = surface.locator('.vs-main canvas')
  for (const view of ['Term', 'Skew', 'Heatmap', 'Smile']) {
    await surface.getByRole('button', { name: view, exact: true }).click()
    // points placed on the chart, not an empty canvas or a note
    await expect.poll(() => canvas.evaluate((c: any) => (c.__stage.current.xs ?? c.__stage.current.placed ?? c.__stage.current.cells).length), { message: view }).toBeGreaterThan(5)
    expect((await canvas.boundingBox())!.height, view).toBeLessThan(200)
  }

  const quality = surface.locator('[data-testid="vol-quality"]')
  const state = surface.locator('.vs-read .last')
  await expect(state).toContainText('Live quote')
  await server.stop()
  await expect(state).toContainText('Stale quote', { timeout: 10_000 })
  await expect(quality).toHaveText(/^0 live, \d+ stale/)
})

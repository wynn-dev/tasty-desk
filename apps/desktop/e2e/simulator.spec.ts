import { expect, test } from '@playwright/test'
import { existsSync, mkdirSync, readFileSync, rmdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { clickOption, expectConnected, launch, panel, pickSymbol, showTab, type Launched } from './app'

// Everything here runs against a simulator server (tdsrv start, env simulator): no network, no account.

let a: Launched
test.afterEach(async () => {
  await a?.close()
})

test('boots into the simulator with streaming prices', async () => {
  a = await launch()
  const { page } = a
  await expect(page.locator('.statusbar .env')).toHaveText('SIMULATOR')
  await expectConnected(page)
  const wlCanvas = panel(page, 'watchlist').locator('canvas.grid-canvas')
  await expect(wlCanvas).toBeVisible()
  const spyLast = () => wlCanvas.evaluate((el: any) => el.__grid?.getRow('SPY')?.last ?? '')
  await expect.poll(spyLast).toMatch(/\d+\.\d{2}/)
  // Prices must move.
  const first = await spyLast()
  await expect.poll(spyLast, { timeout: 15_000 }).not.toBe(first)
  await expect(panel(page, 'positions').locator('tbody tr').first()).toBeVisible()
  const chart = panel(page, 'chart')
  // a new desk opens on the first symbol of the watchlist
  await expect(chart.locator('.symbol-input input')).toHaveValue('SPY')
  await expect(chart.locator('canvas').first()).toBeVisible()
})

test('buys, fills, rests and cancels an order', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  const ticket = panel(page, 'ticket')
  const orders = panel(page, 'orders')
  await pickSymbol(ticket, 'AAPL')
  await expect(ticket.locator('.legs')).toContainText('AAPL')

  // Marketable limit: fills.
  await ticket.getByRole('button', { name: 'Buy', exact: true }).click()
  // Symbol lookups go through the server now; click Ask once the ticket has a quote.
  const priceInput = ticket.locator('.price-row input')
  await expect
    .poll(async () => {
      await ticket.getByRole('button', { name: 'Ask', exact: true }).click()
      return Number(await priceInput.inputValue())
    })
    .toBeGreaterThan(0)
  const askPx = Number(await priceInput.inputValue())
  await ticket.locator('.price-row input').fill(String(Math.round(askPx * 1.02 * 100) / 100))
  await ticket.getByRole('button', { name: 'Review' }).click()
  await expect(ticket.locator('.review.ok')).toBeVisible()
  await ticket.getByRole('button', { name: /^Send/ }).click()
  await expect(ticket.locator('.ok-box')).toContainText('Sent')
  await showTab(page, 'Orders')
  await orders.getByRole('button', { name: 'Filled' }).click()
  await expect(orders.locator('tbody tr', { hasText: 'AAPL' }).first()).toContainText('Filled', { timeout: 10_000 })

  // Far below market: rests, then cancel it.
  await ticket.locator('.price-row input').fill(String(Math.round(askPx * 0.5)))
  await ticket.getByRole('button', { name: 'Review' }).click()
  await ticket.getByRole('button', { name: /^Send/ }).click()
  await expect(ticket.locator('.ok-box')).toContainText('Sent')
  await orders.getByRole('button', { name: /^Working/ }).click()
  const row = orders.locator('tbody tr', { hasText: 'AAPL' }).first()
  await expect(row).toContainText('Live')
  await row.getByRole('button', { name: 'Cancel' }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Cancel order' }).click()
  // the pointer rests over the list, which keeps the cancelled row until it leaves
  await page.mouse.move(0, 0)
  await expect(orders.locator('tbody tr', { hasText: 'AAPL' })).toHaveCount(0)
})

test('holding or hammering Enter sends a reviewed order once (finding #2)', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  const ticket = panel(page, 'ticket')
  await pickSymbol(ticket, 'MSFT')
  await expect(ticket.locator('.legs')).toContainText('MSFT')
  const priceInput = ticket.locator('.price-row input')
  await expect
    .poll(async () => {
      await ticket.getByRole('button', { name: 'Bid', exact: true }).click()
      return Number(await priceInput.inputValue())
    })
    .toBeGreaterThan(0)
  // far below the market: it rests, so every accidental extra send would show up
  await priceInput.fill(String(Math.round(Number(await priceInput.inputValue()) * 0.5)))
  await priceInput.press('Enter')
  await expect(ticket.locator('.review.ok')).toBeVisible()
  // ⌘↵ sends (plain Enter only reviews). Key repeat: one press, then
  // auto-repeat events, then rapid presses, also of plain Enter.
  await priceInput.focus()
  await page.keyboard.down('Meta')
  await page.keyboard.down('Enter')
  await page.keyboard.down('Enter')
  await page.keyboard.down('Enter')
  await page.keyboard.up('Enter')
  await page.keyboard.press('Enter')
  await page.keyboard.press('Enter')
  await page.keyboard.up('Meta')
  await page.keyboard.press('Enter')
  await page.keyboard.press('Enter')
  await expect(ticket.locator('.ok-box')).toContainText('Sent')
  await page.waitForTimeout(1500)
  const sent = await page.evaluate(async () => {
    const list = await (window as any).tasty.intents()
    return list.filter((i: any) => i.operation === 'place' && i.dispatch !== undefined && i.summary.join(' ').includes('MSFT')).length
  })
  expect(sent).toBe(1)
  await showTab(page, 'Orders')
  const orders = panel(page, 'orders')
  await orders.getByRole('button', { name: /^Working/ }).click()
  await expect(orders.locator('tbody tr', { hasText: 'MSFT' })).toHaveCount(1)
})

test('an edit after review invalidates it: nothing unreviewed can be sent', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  const ticket = panel(page, 'ticket')
  await pickSymbol(ticket, 'AAPL')
  const priceInput = ticket.locator('.price-row input')
  await priceInput.fill('1')
  await ticket.getByRole('button', { name: 'Review' }).click()
  await expect(ticket.getByRole('button', { name: /^Send/ })).toBeVisible()
  await expect(ticket.locator('.review-frozen')).toContainText('Account 5WT00001')
  // change the quantity: the review is gone, Send with it
  await ticket.getByRole('textbox', { name: 'Quantity' }).fill('3')
  await expect(ticket.getByRole('button', { name: /^Send/ })).toHaveCount(0)
  await expect(ticket.getByRole('button', { name: 'Review' })).toBeVisible()
})

test('option chain stages a leg into the linked ticket', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  await page.locator('.dv-actions button[title="Add panel"]').first().click()
  await page.locator('.add-menu').getByText('Option Chain').click()
  const chain = panel(page, 'chain')
  await pickSymbol(chain, 'SPY')
  // the strike at the money is in view however small the window
  const { strike } = await clickOption(page, chain, 'cAsk')
  const ticket = panel(page, 'ticket')
  await expect(ticket.locator('.legs')).toContainText(new RegExp(`SPY .* ${strike}C`))
  await ticket.getByRole('button', { name: 'Review' }).click()
  await expect(ticket.locator('.review.ok')).toBeVisible()
})

test('an option click reaches the ticket at once while settings are being saved to a slow disk', async () => {
  a = await launch()
  const { app, home, page } = a
  await expectConnected(page)
  await page.locator('.dv-actions button[title="Add panel"]').first().click()
  await page.locator('.add-menu').getByText('Option Chain').click()
  const chain = panel(page, 'chain')
  const legs = panel(page, 'ticket').locator('.legs')
  await pickSymbol(chain, 'SPY')
  /** from aiming at the cell: the mouse goes through the main process as well. Only calls: a Mac's wider font leaves the puts' ask no room */
  const pick = async (rows: number) => {
    const from = Date.now()
    const { strike } = await clickOption(page, chain, 'cAsk', { rows })
    await expect(legs).toContainText(new RegExp(`SPY .* ${strike}C`), { timeout: 10_000 })
    return Date.now() - from
  }
  await pick(1) // the quotes are there
  // Whatever holds up the app until it is written takes three seconds.
  await app.evaluate(() => {
    const fs = process.getBuiltinModule('node:fs')
    const { writeFileSync } = fs
    fs.writeFileSync = (...args) => {
      if (String(args[0]).includes('state.json')) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3000)
      writeFileSync(...args)
    }
    process.getBuiltinModule('node:module').syncBuiltinESMExports()
  })
  const file = join(home, 'state.json')
  const saved = () => existsSync(file) && JSON.parse(readFileSync(file, 'utf8')).settings.flushIntervalMs === 50
  await page.evaluate(() => window.tasty.updateSettings({ flushIntervalMs: 50 }))
  let slowest = 0
  for (let i = 0, done = false; !done; i++) {
    done = saved() // one more click after it
    slowest = Math.max(slowest, await pick(i % 2))
  }
  expect(slowest).toBeLessThan(2500)
})

test('the strategy builder fills the ticket and sends nothing', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  await page.locator('.dv-actions button[title="Add panel"]').first().click()
  await page.locator('.add-menu').getByText('Option Chain').click()
  const chain = panel(page, 'chain')
  await pickSymbol(chain, '/ES')
  await expect(chain.locator('.opt-header')).toContainText('Futures have no IV rank')
  await chain.getByRole('button', { name: 'Strategy' }).click()
  const builder = chain.getByRole('region', { name: 'Strategy builder' })
  await builder.getByRole('tab', { name: 'Butterfly' }).click()
  // The strategy stays when the underlying changes; its strikes do not.
  await pickSymbol(chain, 'SPY')
  await expect(builder.locator('.sb-legs')).toContainText('SPY')
  await pickSymbol(chain, '/ES')
  await expect(builder.locator('.sb-legs')).toContainText('/ES')
  await expect(builder.getByRole('tab', { name: 'Butterfly' })).toHaveAttribute('aria-selected', 'true')
  await builder.getByLabel('Quantity').fill('3')
  await expect(builder.locator('.sb-legs tbody tr td:first-child')).toHaveText(['+3', '−6', '+3'], { timeout: 20_000 })
  // A click on a strike in the chain moves the middle of the butterfly there.
  const canvas = chain.locator('canvas.grid-canvas')
  // The builder leaves strikes in view to click, also in a small window.
  const { strike, at, whole } = (await canvas.evaluate((el: any) => {
    const g = el.__grid
    const height = el.getBoundingClientRect().height
    const inView = Array.from({ length: g.rowCount() }, (_, r) => ({ r, at: g.cellPoint(r, 'strike') })).filter(({ at }) => at.y > 45 && at.y + 11 <= height)
    const row = inView.find(({ r }) => r !== g.levels().atm)!
    return { strike: String(g.getRow(row.r).strike), at: row.at, whole: inView.length }
  })) as { strike: string; at: { x: number; y: number }; whole: number }
  expect(whole).toBeGreaterThanOrEqual(4)
  await canvas.click({ position: at })
  await expect(builder.locator('.sb-legs tbody tr').nth(1)).toContainText(`${strike} Put`)
  await expect(builder.locator('.sb-price')).toContainText('debit')
  const orders = () => page.evaluate(async () => (await (window as any).tasty.accountSnapshot()).orders.length)
  const before = await orders()
  await builder.getByRole('button', { name: 'Stage 3-leg ticket' }).click()

  const ticket = panel(page, 'ticket')
  await expect(ticket.locator('.legs tbody tr')).toHaveCount(3)

  // Chromium's thead rule also computes to auto on screen, but retains media
  // queries as quotes change. Use a distinct fallback to check both overrides.
  const fallback = await page.addStyleTag({ content: 'thead { break-inside: avoid }' })
  for (const header of [builder.locator('.sb-legs thead'), ticket.locator('.legs thead')]) {
    expect(await header.evaluate((el) => getComputedStyle(el).breakInside)).toBe('auto')
  }
  await fallback.evaluate((el) => el.parentNode?.removeChild(el))

  // Three units of 1-2-1, not one of 3-6-3; bought for a debit, in the $50 contract.
  expect(await ticket.locator('.legs tbody input').evaluateAll((els: any[]) => els.map((e) => e.value))).toEqual(['1', '2', '1'])
  await expect(ticket.locator('label', { hasText: 'Quantity' }).locator('input')).toHaveValue('3')
  const price = Number(await ticket.locator('.price-row input').inputValue())
  expect(price).toBeGreaterThan(0)
  await expect(ticket.locator('.seg button.on', { hasText: 'Debit' })).toBeVisible()
  await expect(ticket).toContainText((price * 3 * 50).toLocaleString('en-US', { style: 'currency', currency: 'USD' }))
  await ticket.getByRole('button', { name: 'Review' }).click()
  await expect(ticket.locator('.review.ok')).toBeVisible()
  expect(await orders()).toBe(before)
})

test('the strategy builder confirms only what a ticket took', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  await page.locator('.dv-actions button[title="Add panel"]').first().click()
  await page.locator('.add-menu').getByText('Option Chain').click()
  const chain = panel(page, 'chain')
  const ticket = panel(page, 'ticket')
  const type = ticket.locator('label', { hasText: 'Order type' }).locator('select')
  const link = async (from: string, to: string) => {
    await chain.getByLabel(`Link group ${from}`).click()
    await chain.locator('.link-menu').getByLabel(to, { exact: true }).click()
  }
  await pickSymbol(chain, 'SPY')
  await type.selectOption('Market')
  await chain.getByRole('button', { name: 'Strategy' }).click()
  const builder = chain.getByRole('region', { name: 'Strategy builder' })
  const note = builder.locator('.sb-note')

  // Both inner strikes at the money: no condor, and no width to claim.
  await builder.getByRole('tab', { name: 'Iron condor' }).click()
  await builder.locator('.sb-presets').getByRole('button', { name: '50' }).click()
  await expect(builder.locator('.sb-legs')).toContainText('must be below', { timeout: 20_000 })
  await expect(builder.locator('.sb-controls')).not.toContainText('NaN')

  // A single leg staged at a price is a limit order, whatever the ticket was set to.
  await builder.getByRole('tab', { name: 'Single' }).click()
  await expect(builder.locator('.sb-price')).toContainText('debit')
  // Its breakeven lies between strikes that are not legs: they stream for the probability too.
  await expect(builder.locator('.sb-figs > div', { hasText: 'Prob. of profit' }).locator('dd')).toHaveText(/^[1-9]\d?%$/)
  await builder.getByRole('button', { name: 'Stage ticket' }).click()
  await expect(note).toContainText(/Staged at [\d.]+ debit/)
  await expect(type).toHaveValue('Limit')
  // The ticket's field drops the note's trailing zeros: 2.5 is 2.50.
  const said = Number(/Staged at ([\d.]+) debit/.exec(await note.innerText())?.[1])
  expect(Number(await ticket.locator('.price-row input').inputValue())).toBe(said)

  // An invalid size stays on screen and cannot be staged as its valid prefix.
  await builder.getByRole('tab', { name: 'Vertical' }).click()
  const stage = builder.getByRole('button', { name: 'Stage 2-leg ticket' })
  await expect(builder.locator('.sb-price')).toContainText('credit', { timeout: 20_000 })
  const size = builder.getByLabel('Quantity')
  for (const bad of ['12000', '', '0']) {
    await size.fill(bad)
    await size.blur()
    await expect(size).toHaveValue(bad)
    await expect(note).toContainText('Quantity must be a whole number')
    await expect(stage).toBeDisabled()
  }
  await size.fill('2')

  // Nobody listens on green: say so, and leave the red ticket alone.
  await link('red', 'green')
  await pickSymbol(chain, 'SPY')
  await expect(stage).toBeEnabled({ timeout: 20_000 })
  await stage.click()
  await expect(note).toContainText('No open ticket is linked to green')
  await expect(ticket.locator('.legs tbody tr')).toHaveCount(0)
  await link('green', 'red')
  await expect(stage).toBeEnabled({ timeout: 20_000 })
  await expect(builder.locator('.sb-price')).toContainText('credit')
  await stage.click()
  await expect(note).toContainText(/Staged at [\d.]+ credit/)
  await expect(ticket.locator('.legs tbody tr')).toHaveCount(2)

  // Another basis is another draft: the confirmation goes.
  await builder.getByRole('button', { name: 'Natural' }).click()
  await expect(note).toContainText('Staging fills the ticket')
})

test('the strategy builder stays usable at every panel size, and gives the chain back', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  await page.locator('.dv-actions button[title="Add panel"]').first().click()
  await page.locator('.add-menu').getByText('Option Chain').click()
  const chain = panel(page, 'chain')
  const canvas = chain.locator('canvas.grid-canvas')
  await pickSymbol(chain, 'SPY')
  await expect(canvas).toBeVisible()
  const strikesFrom = () => canvas.evaluate((el: any) => el.__grid.visibleRows()[0])
  const resize = (w: number, h: number) =>
    chain.locator('.panel').evaluate((p, [w, h]) => void (p.style.cssText = `position:fixed;left:0;top:0;z-index:1500;width:${w}px;height:${h}px`), [w, h])
  const [fullW, fullH] = await page.evaluate(() => [innerWidth, innerHeight])
  await chain.getByRole('button', { name: 'Strategy' }).click()
  await expect(chain.locator('.sb-legs tbody tr')).toHaveCount(2, { timeout: 20_000 })

  // The two sizes from the review, CI's chain panel, then everything from 300 x 180 up to the window.
  const sizes = [[400, 260], [720, 220], [430, 624]]
  for (const w of [300, 400, 550, 720, 860, fullW]) for (let h = 180; h < fullH; h += 20) sizes.push([w, h])
  sizes.push([fullW, fullH])
  const seen = { covered: 0, shared: 0, loose: 0 }
  for (const [w, h] of sizes) {
    await resize(w, h)
    const r = await chain.locator('.panel').evaluate(async (p) => {
      await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))
      const q = (s: string) => p.querySelector<HTMLElement>(s)!
      // Scrolled to, as a person would, then hit in the middle.
      const hit = (s: string) => {
        const el = q(s)
        el.scrollIntoView({ block: 'center', inline: 'nearest' })
        const b = el.getBoundingClientRect()
        const at = document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2)
        return at !== null && el.contains(at)
      }
      const sb = q('.sb').getBoundingClientRect()
      const body = q('.chain-body')
      return {
        tab: hit('.sb-tabs button:nth-child(3)'),
        control: hit('.sb-field input[aria-label="Quantity"]'),
        leg: hit('.sb-legs tbody tr'),
        stage: hit('.sb-foot button.primary'),
        inside: sb.bottom <= p.getBoundingClientRect().bottom + 0.5,
        covered: getComputedStyle(body).visibility === 'hidden',
        fillsBody: Math.abs(sb.height - q('.chain-main').clientHeight) < 1,
        strikes: body.clientHeight,
        sticky: getComputedStyle(q('.sb-foot')).position === 'sticky',
        fits: sb.height >= q('.sb-tabs').offsetHeight + q('.sb-legs tbody tr').offsetHeight + q('.sb-foot').offsetHeight
      }
    })
    const size = `${w} x ${h}: ${JSON.stringify(r)}`
    expect(r.tab && r.control && r.leg && r.stage && r.inside, size).toBe(true)
    expect(r.covered ? r.fillsBody : r.strikes >= 144, size).toBe(true)
    expect(r.fits || !r.sticky, size).toBe(true)
    seen[r.covered ? (r.sticky ? 'covered' : 'loose') : 'shared']++
  }
  for (const n of Object.values(seen)) expect(n, JSON.stringify(seen)).toBeGreaterThan(0)

  // A real click on a tab in a short panel; closing the builder brings back the strikes scrolled to.
  await resize(400, 260)
  await chain.getByRole('button', { name: 'Close strategy builder' }).click()
  await canvas.hover()
  // On a tall display the first row can already be below 10 before the wheel event arrives.
  const start = await strikesFrom()
  await page.mouse.wheel(0, start === 0 ? 88 : -88)
  await expect.poll(strikesFrom).not.toBe(start)
  await expect.poll(strikesFrom).toBeLessThan(10)
  const before = await strikesFrom()
  await chain.getByRole('button', { name: 'Strategy' }).click()
  await chain.getByRole('tab', { name: 'Straddle' }).click()
  await expect(chain.getByRole('tab', { name: 'Straddle' })).toHaveAttribute('aria-selected', 'true')
  await expect(canvas).toBeHidden()
  await chain.getByRole('button', { name: 'Close strategy builder' }).click()
  await expect(canvas).toBeVisible()
  expect(await strikesFrom()).toBe(before)
})

test('the options header and the builder price are readable at every panel width', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  await page.locator('.dv-actions button[title="Add panel"]').first().click()
  await page.locator('.add-menu').getByText('Option Chain').click()
  const chain = panel(page, 'chain')
  // Text that runs past the box it belongs in, at any width from 300 px up.
  const cutOff = (text: string, box: string) =>
    chain.locator('.panel').evaluate(
      async (p, [text, box]) => {
        const out: string[] = []
        // Columns share edges, so text inside its own column is clear of the next one.
        for (let w = 300; w <= 1000; w += 5) {
          p.style.cssText = `position:fixed;left:0;top:0;z-index:1500;width:${w}px;height:560px`
          await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))
          for (const el of p.querySelectorAll<HTMLElement>(text)) {
            const range = document.createRange()
            range.selectNodeContents(el)
            const [t, b] = [range.getBoundingClientRect(), el.closest(box)!.getBoundingClientRect()]
            if (t.right > Math.min(b.right, w) + 0.5 || t.left < Math.max(b.left, 0) - 0.5) out.push(`${w}: ${el.textContent}`)
          }
        }
        return out
      },
      [text, box]
    )

  // MSFT has an estimated earnings date with a time of day, the longest cell there is.
  await pickSymbol(chain, 'MSFT')
  await expect(chain.locator('.opt-header')).toContainText('Earnings (est.)')
  expect(await cutOff('.oh-label, .oh-value', '.oh-cell')).toEqual([])

  // Check MSFT and longer readings with roughly 12% wider text on Linux.
  // Streaming quotes can't overwrite the long values on a copy of the header.
  await chain.locator('.opt-header').evaluate((header) => {
    header.style.letterSpacing = '0.8px'
    const copy = header.cloneNode(true) as HTMLElement
    const readings = [
      ['100.0'], ['100.0'], ['215.3%'], ['106.9%'], ['+108.4', 'pts'],
      ['May 28 ’28', '365d BMO'], ['Mar 31 ’28', '307d'], ['5', '/ 5'],
      ['123.45', 'Mar 31 ’28 SPXW'], ['123.45', 'Mar 31 ’28 SPXW']
    ]
    copy.querySelectorAll('.oh-value').forEach((el, i) => {
      const [value, note] = readings[i]
      el.querySelector('b')!.textContent = value
      if (note) (el.querySelector('.oh-exp') ?? el.querySelector('em')!).textContent = note
    })
    header.after(copy)
  })
  expect(await cutOff('.oh-label, .oh-value', '.oh-cell')).toEqual([])
  await chain.locator('.opt-header').last().evaluate((copy) => copy.remove())
  await chain.locator('.opt-header').evaluate((header) => header.style.removeProperty('letter-spacing'))

  await pickSymbol(chain, 'SPY')
  await chain.getByRole('button', { name: 'Strategy' }).click()
  await chain.getByRole('tab', { name: 'Straddle' }).click()
  await chain.getByLabel('Quantity').fill('5000')
  await expect(chain.locator('.sb-total')).toContainText(/\$\d,\d{3},\d{3}/, { timeout: 20_000 })
  expect(await cutOff('.sb-price button', '.seg')).toEqual([])
  expect(await cutOff('.sb-price', '.sb-risk')).toEqual([])

  // The longest legs beside the longest price: two dates, index strikes and quotes, four-figure sizes.
  await pickSymbol(chain, 'SPX')
  await expect(chain.locator('.opt-header')).toHaveAttribute('aria-label', /SPX/)
  await chain.getByRole('tab', { name: 'Calendar' }).click()
  await chain.getByLabel('Quantity').fill('9999')
  await expect(chain.locator('.sb-legs tbody tr')).toHaveCount(2, { timeout: 20_000 })
  await expect(chain.locator('.sb-total')).toContainText(/\$\d+,\d{3},\d{3}/, { timeout: 20_000 })
  expect(await cutOff('.sb-legs h3, .sb-legs td', '.sb-legs')).toEqual([])
  expect(await cutOff('.sb-price, .sb-figs dt, .sb-figs dd', '.sb-risk')).toEqual([])

  // A far leg in a later year shows the year as well, at a strike that far date lists.
  await chain.getByRole('button', { name: 'Strike', exact: true }).click()
  const far = chain.locator('.sb-field select')
  await far.selectOption({ index: (await far.locator('option').count()) - 1 })
  await expect(async () => {
    if (!(await chain.locator('.sb-legs table').count())) await chain.getByLabel('Strike up').click()
    await expect(chain.locator('.sb-legs tbody tr')).toHaveCount(2, { timeout: 200 })
  }).toPass({ timeout: 20_000 })
  await expect(chain.locator('.sb-legs tbody tr').last()).toContainText(/’\d\d .*\d+\.\d\d × \d+\.\d\d/, { timeout: 20_000 })
  expect(await cutOff('.sb-legs h3, .sb-legs td', '.sb-legs')).toEqual([])
  expect(await cutOff('.sb-price, .sb-figs dt, .sb-figs dd', '.sb-risk')).toEqual([])

  // A nine-digit total can outgrow even a row of its own on a Mac.
  await chain.locator('.sb-price').evaluate((line) => (line.style.letterSpacing = '0.8px'))
  expect(await cutOff('.sb-price', '.sb-risk')).toEqual([])
})

test('a read-only server blocks sending and cancelling', async () => {
  a = await launch({ readOnly: true })
  const { page } = a
  await expectConnected(page)
  await expect(page.locator('.statusbar')).toContainText('READ-ONLY')
  const ticket = panel(page, 'ticket')
  await pickSymbol(ticket, 'AAPL')
  await ticket.getByRole('button', { name: 'Review' }).click()
  await expect(ticket.locator('.review')).toBeVisible()
  await expect(ticket.getByRole('button', { name: /^Send/ })).toHaveCount(0)
  await showTab(page, 'Orders')
  await expect(panel(page, 'orders').getByRole('button', { name: 'Cancel all' })).toBeDisabled()
  // Even a direct IPC call from the page is refused by the server.
  const res = await page.evaluate(async () => {
    const t = (window as any).tasty
    const plan = await t.planCancels([{ accountNumber: '5WT00001', orderId: '1' }])
    const item = plan.items[0]
    return item.intent
      ? t.cancelOrders(plan.id).then((r: any) => r[0].error ?? 'sent', (e: Error) => e.message)
      : item.error
  })
  expect(res).toMatch(/read-only/i)
  const sub = await page.evaluate(async () => {
    const t = (window as any).tasty
    const i = await t.preview({ accountNumber: '5WT00001', order: { orderType: 'Market', timeInForce: 'Day', legs: [{ instrumentType: 'Equity', symbol: 'AAPL', quantity: 1, action: 'Buy to Open' }] } })
    return t.submitIntent({ intentId: i.id, accountNumber: i.accountNumber }).then(
      () => 'sent',
      (e: Error) => e.message
    )
  })
  expect(sub).toMatch(/read-only/i)
  // The checkbox cannot turn it off. (The gear steps aside for the refused order's news.)
  await page.locator('.statusbar .env').click()
  await page.getByRole('tab', { name: 'Orders & alerts' }).click()
  const box = page.locator('.modal input[name="read-only"]')
  await box.uncheck({ force: true }).catch(() => {})
  await expect(box).toBeChecked()
  await expect(box).toBeDisabled()
  await expect(page.locator('.modal')).toContainText('Locked: the server’s config or start options set it to read-only. It can only be turned off there.')
})

test('pops a panel into a second window and restores both after restart', async () => {
  a = await launch()
  const { app, page } = a
  await expectConnected(page)
  const popped = app.waitForEvent('window')
  await page.locator('.dv-groupview').filter({ has: page.locator('[data-panel="positions"]') }).locator('.dv-actions button[title^="Move to a new window"]').first().click()
  const w2 = await popped
  await expect(w2.locator('[data-panel="positions"] tbody tr').first()).toBeVisible()
  expect(app.windows().length).toBe(2)
  const { home, server } = a
  await a.close({ keepHome: true, keepServer: true })
  a = await launch({ home, server })
  await expect.poll(() => a.app.windows().length, { timeout: 15_000 }).toBe(2)
  // Windows render their saved layouts asynchronously; wait until both have.
  const kinds = async () =>
    Promise.all(a.app.windows().map((p) => p.locator('[data-panel]').evaluateAll((els) => els.map((e) => e.getAttribute('data-panel')))))
  await expect.poll(async () => (await kinds()).every((k) => k.length > 0), { timeout: 15_000 }).toBe(true)
  const restored = await kinds()
  expect(restored.flat()).toContain('positions')
  expect(restored.find((k) => k.length === 1)).toEqual(['positions'])
  // Reconnected with the stored device key, no new pairing.
  await expectConnected(a.page)
  await a.close()
  await server.stop()
})

test('a save that fails never blocks the app or its quit, and is written later', async () => {
  a = await launch()
  await expectConnected(a.page)
  const { home, server } = a
  const saved = () => JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).settings.flushIntervalMs
  // folders where the saves write their file: the one that waits for nothing, and the one at quitting
  const blocks = ['state.json.next', 'state.json.tmp'].map((f) => join(home, f))

  blocks.forEach((b) => mkdirSync(b))
  let log = ''
  a.app.process().stderr!.on('data', (d) => (log += d))
  await a.page.evaluate(() => window.tasty.updateSettings({ flushIntervalMs: 50 }))
  await expect.poll(() => log).toContain('state.json not saved')
  blocks.forEach((b) => rmdirSync(b))
  await a.close({ keepHome: true, keepServer: true })
  expect(saved()).toBe(50)

  // Still failing when the app quits: it exits, and the last good file stays.
  a = await launch({ home, server })
  await expectConnected(a.page)
  blocks.forEach((b) => mkdirSync(b))
  await a.page.evaluate(() => window.tasty.updateSettings({ flushIntervalMs: 60 }))
  await a.close({ keepHome: true })
  expect(saved()).toBe(50)
  await server.stop()
  rmSync(home, { recursive: true, force: true })
})

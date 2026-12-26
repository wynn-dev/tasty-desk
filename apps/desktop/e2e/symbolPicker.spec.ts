import { expect, test } from '@playwright/test'
import { nameOfSymbol } from '@tasty-desk/core/symbols'
import { clickOption, expectConnected, launch, panel, type Launched } from './app'

// Enter in the symbol picker takes the highlighted row and nothing else.
// Lookups are scripted in the main process, so late and unknown answers are exact.

let a: Launched
test.afterEach(async () => {
  await a?.close()
})

/**
 * Known symbols are AAP, AAPL, F, FDX, MSFT, /ESZ6 (also as /ES) and one option;
 * anything else is unknown. Answers for a text listed in `held` wait for release().
 */
async function start(held: { search?: string[]; resolve?: string[] } = {}) {
  a = await launch()
  const { app, page } = a
  await expectConnected(page)
  await app.evaluate(({ ipcMain }, held) => {
    const names: Record<string, string> = { AAPL: 'Apple Inc.', AAP: 'Advance Auto Parts', FDX: 'FedEx', F: 'Ford Motor', MSFT: 'Microsoft Corp.', '/ES': 'E-mini S&P 500' }
    const extra: Record<string, string> = { '/ESZ6': 'Future', 'AAPL  261218C00200000': 'Equity Option' }
    const t = { searched: [] as string[], resolved: [] as string[], waiting: {} as Record<string, () => void> }
    ;(globalThis as any).__picker = t
    const hold = (kind: 'search' | 'resolve', q: string) =>
      held[kind]?.includes(q)
        ? new Promise<void>((r) => {
            const before = t.waiting[`${kind} ${q}`]
            t.waiting[`${kind} ${q}`] = () => (before?.(), r())
          })
        : undefined
    ipcMain.removeHandler('sym:search')
    ipcMain.handle('sym:search', async (_e, q: string) => {
      t.searched.push(q)
      await hold('search', q)
      // Like a broker's search: by relevance, not exact first, and AAP is missing altogether.
      return Object.entries(names)
        .filter(([s, d]) => s !== 'AAP' && s !== 'F' && (s.startsWith(q) || d.toUpperCase().includes(q)))
        .map(([symbol, description]) => ({ symbol, description }))
        .concat(q === 'F' ? [{ symbol: 'F', description: 'Ford Motor' }] : [])
    })
    ipcMain.removeHandler('sym:resolve')
    ipcMain.handle('sym:resolve', async (_e, input: string) => {
      t.resolved.push(input)
      await hold('resolve', input)
      const s = input === '/ES' ? '/ESZ6' : input
      if (!names[s] && !extra[s]) throw new Error(`Unknown symbol ${s}`)
      return { symbol: s, instrumentType: extra[s] ?? 'Equity', streamerSymbol: s, description: names[s] ?? '' }
    })
  }, held)
  const at = (kind: string) => {
    const p = panel(page, kind)
    return { input: p.locator('.symbol-input input').first(), hits: p.locator('.search-hits .hit'), hi: p.locator('.search-hits .hit.hi'), legs: p.locator('.legs'), alert: p.getByRole('alert') }
  }
  /** Let one held answer through, once the app has asked for it. */
  const release = async (key: string) => {
    await expect.poll(() => app.evaluate((_e, k) => k in (globalThis as any).__picker.waiting, key)).toBe(true)
    await app.evaluate((_e, k) => {
      const { waiting } = (globalThis as any).__picker
      waiting[k]()
      delete waiting[k]
    }, key)
  }
  return { page, ticket: at('ticket'), chart: at('chart'), watchlist: at('watchlist'), release }
}

test('a text that is itself a symbol is the first, highlighted row, and Enter takes it', async () => {
  const { ticket, chart } = await start()
  // The search does not even list AAP; the list still starts with it, under its own name.
  await ticket.input.fill('AAP')
  await expect(ticket.hits).toHaveText(['AAP Advance Auto Parts', 'AAPL Apple Inc.'])
  await expect(ticket.hi).toHaveText('AAP Advance Auto Parts')
  await ticket.input.press('Enter')
  await expect(ticket.legs).toContainText('AAP')
  await expect(ticket.legs).not.toContainText('AAPL')
  // The search lists F last.
  await chart.input.fill('F')
  await expect(chart.hits.first()).toHaveText('F Ford Motor')
  await expect(chart.hi).toHaveText('F Ford Motor')
  await chart.input.press('Enter')
  await expect(chart.input).toHaveValue('F')
})

test('Enter takes the highlighted first row when the text is not a symbol', async () => {
  const { ticket } = await start()
  await ticket.input.fill('APPLE')
  await expect(ticket.hi).toHaveText('AAPL Apple Inc.')
  await ticket.input.press('Enter')
  await expect(ticket.input).toHaveValue('AAPL')
  await expect(ticket.legs).toContainText('AAPL')
})

test('Enter before the results resolves exactly the typed text, and the late results stay away', async () => {
  const { page, ticket, release } = await start({ search: ['AAP'] })
  await ticket.input.fill('AAP')
  await expect.poll(() => a.app.evaluate(() => (globalThis as any).__picker.searched)).toContain('AAP')
  await ticket.input.press('Enter')
  await expect(ticket.legs).toContainText('AAP')
  await release('search AAP')
  await page.waitForTimeout(500)
  await expect(ticket.hits).toHaveCount(0)
  await expect(ticket.input).toHaveValue('AAP')
  await expect(ticket.legs).not.toContainText('AAPL')
})

test('type and Enter at once: a symbol is staged, an unknown text says so and stages nothing', async () => {
  const { page, ticket } = await start()
  await ticket.input.fill('APPL')
  await ticket.input.press('Enter')
  await expect(ticket.alert).toHaveText('Unknown symbol APPL')
  await page.waitForTimeout(500)
  await expect(ticket.hits).toHaveCount(0)
  await expect(ticket.legs).toHaveCount(0)
  await ticket.input.fill('MSFT')
  await ticket.input.press('Enter')
  await expect(ticket.legs).toContainText('MSFT')
  await expect(ticket.alert).toHaveCount(0)
})

test('results for an older text are dropped, on screen and on arrival', async () => {
  const { page, ticket, release } = await start({ search: ['AA', 'FD'] })
  await ticket.input.fill('AAPL')
  await expect(ticket.hits).toHaveCount(1)
  // Rows for AAPL are gone as soon as the text is something else.
  await ticket.input.fill('AA')
  await expect(ticket.hits).toHaveCount(0)
  await release('search AA')
  await expect(ticket.hi).toHaveText('AAPL Apple Inc.')
  await ticket.input.fill('FD')
  await expect.poll(() => a.app.evaluate(() => (globalThis as any).__picker.searched)).toContain('FD')
  await ticket.input.fill('MSFT')
  await expect(ticket.hits).toHaveText(['MSFT Microsoft Corp.'])
  await release('search FD')
  await page.waitForTimeout(300)
  await expect(ticket.hits).toHaveText(['MSFT Microsoft Corp.'])
})

test('a slow answer to an earlier Enter never replaces a later symbol', async () => {
  const { page, ticket, release } = await start({ resolve: ['AAP'] })
  await ticket.input.fill('AAP')
  await ticket.input.press('Enter')
  await ticket.input.fill('MSFT')
  await ticket.input.press('Enter')
  await expect(ticket.legs).toContainText('MSFT')
  await release('resolve AAP')
  await page.waitForTimeout(300)
  await expect(ticket.legs).toContainText('MSFT')
  await expect(ticket.input).toHaveValue('MSFT')
})

test('a box that was left names what its panel shows, also when the lookup fails later', async () => {
  const { page, chart, ticket, release } = await start({ resolve: ['ABCD', 'MSFT'] })
  await chart.input.fill('APPL')
  await chart.input.press('Enter')
  await expect(chart.alert).toHaveText('Unknown symbol APPL')
  await expect(chart.input).toHaveValue('APPL')
  await page.locator('.tdc-chart').click()
  await expect(chart.input).toHaveValue('SPY')
  await expect(chart.alert).toHaveCount(0)
  await chart.input.fill('ABCD')
  await chart.input.press('Enter')
  await page.locator('.tdc-chart').click()
  await release('resolve ABCD')
  await expect(chart.input).toHaveAttribute('title', 'Unknown symbol ABCD')
  await expect(chart.input).toHaveValue('SPY')
  // The ticket is for what was entered from the Enter on: Escape changes neither its order nor its name.
  await ticket.input.fill('MSFT')
  await ticket.input.press('Enter')
  await ticket.input.press('Escape')
  await expect(ticket.input).toHaveValue('MSFT')
  await release('resolve MSFT')
  await expect(ticket.legs).toContainText('MSFT')
  await expect(ticket.input).toHaveValue('MSFT')
  await expect(chart.input).toHaveValue('MSFT')
})

test('arrow keys, mouse and Escape', async () => {
  const { page, ticket, watchlist } = await start()
  // A list that opens under a resting pointer keeps its first row highlighted.
  const box = (await ticket.input.boundingBox())!
  await page.mouse.move(box.x + 20, box.y + box.height + 35)
  await ticket.input.fill('AAP')
  await expect(ticket.hits).toHaveCount(2)
  const second = (await ticket.hits.nth(1).boundingBox())!
  expect(box.y + box.height + 35).toBeGreaterThan(second.y)
  expect(box.y + box.height + 35).toBeLessThan(second.y + second.height)
  await page.waitForTimeout(300)
  await expect(ticket.hi).toHaveText('AAP Advance Auto Parts')
  // Moving it moves the one highlight; so do the arrows.
  await page.mouse.move(second.x + 40, second.y + second.height / 2)
  await expect(ticket.hi).toHaveText('AAPL Apple Inc.')
  await ticket.input.press('ArrowUp')
  await expect(ticket.hi).toHaveText('AAP Advance Auto Parts')
  await ticket.input.press('ArrowDown')
  await expect(ticket.hi).toHaveText('AAPL Apple Inc.')
  // A press that slips off a result leaves the search open.
  await page.mouse.down()
  await ticket.input.hover()
  await page.mouse.up()
  await expect(ticket.hits).toHaveCount(2)
  // Escape gives the typing up: the box names what the ticket shows.
  await ticket.input.press('Escape')
  await expect(ticket.hits).toHaveCount(0)
  await expect(ticket.input).toHaveValue('SPY')
  // A click takes the clicked row, here into the watchlist.
  await watchlist.input.fill('FED')
  await watchlist.hits.filter({ hasText: 'FDX' }).click()
  await expect(watchlist.input).toHaveValue('')
  await expect(watchlist.hits).toHaveCount(0)
})

test('the next symbol typed after Enter or a click into the box replaces the last one, in every panel', async () => {
  const { page, ticket, chart, watchlist } = await start()
  for (const [name, at] of Object.entries({ ticket, chart, watchlist })) {
    // `keyboard.type` types where the cursor is, as a person does; `fill` would clear the box first.
    const next = async (symbol: string) => {
      await page.keyboard.type(symbol)
      await expect(at.input, name).toHaveValue(symbol)
      await page.keyboard.press('Enter')
      await expect(page.locator('.symbol-input .spinner')).toHaveCount(0)
      // the box that adds to a list is empty for the next one
      await expect(at.input, name).toHaveValue(at === watchlist ? '' : symbol)
    }
    await at.input.click()
    await next('AAPL')
    await next('MSFT')
    // a click into the box while it still has the cursor, and one after it was left
    await at.input.click()
    await next('FDX')
    await at.input.blur()
    await at.input.click()
    await next('AAPL')
  }
  // while typing, a click still puts the cursor where it was made
  await page.keyboard.type('MSFT')
  await watchlist.input.click({ position: { x: 4, y: 8 } })
  expect(await watchlist.input.evaluate((el: HTMLInputElement) => el.selectionStart === el.selectionEnd)).toBe(true)
})

test('futures and option symbols', async () => {
  const { ticket } = await start()
  await ticket.input.fill('/ES')
  await expect(ticket.hi).toHaveText('/ES E-mini S&P 500')
  await ticket.input.press('Enter')
  await expect(ticket.input).toHaveValue('/ESZ6')
  // Not in the search results, yet a valid symbol.
  await ticket.input.fill('')
  await ticket.input.fill('/ESZ6')
  await expect(ticket.hi).toContainText('/ESZ6')
  await ticket.input.press('Enter')
  await expect(ticket.legs).toContainText('/ESZ6')
  await ticket.input.fill('AAPL  261218C00200000')
  await ticket.input.press('Enter')
  await expect(ticket.legs).toContainText('200')
})

test('a slow Enter never replaces a newer pick in a linked panel', async () => {
  const { page, ticket, chart, release } = await start({ resolve: ['AAPL'] })
  await ticket.input.fill('AAPL')
  await ticket.input.press('Enter')
  await chart.input.fill('MSFT')
  await chart.input.press('Enter')
  await expect(ticket.legs).toContainText('MSFT')
  await release('resolve AAPL')
  await page.waitForTimeout(300)
  await expect(ticket.input).toHaveValue('MSFT')
  await expect(chart.input).toHaveValue('MSFT')
  await expect(ticket.legs).toContainText('MSFT')
  await expect(ticket.legs).not.toContainText('AAPL')
})

test('a slow Enter never replaces a newer text and its highlighted row', async () => {
  const { page, ticket, release } = await start({ resolve: ['AAP'] })
  await ticket.input.fill('AAP')
  await ticket.input.press('Enter')
  await ticket.input.fill('MSFT')
  await expect(ticket.hi).toHaveText('MSFT Microsoft Corp.')
  await release('resolve AAP')
  await page.waitForTimeout(300)
  await expect(ticket.input).toHaveValue('MSFT')
  await expect(ticket.hi).toHaveText('MSFT Microsoft Corp.')
  await expect(ticket.legs).toHaveCount(0)
  await ticket.input.press('Enter')
  await expect(ticket.legs).toContainText('MSFT')
})

test('a slow Enter never replaces a spread staged into the ticket meanwhile', async () => {
  const { page, ticket, release } = await start({ resolve: ['AAPL'] })
  await ticket.input.fill('AAPL')
  await ticket.input.press('Enter')
  // As the chain stages it: both legs at once, so the ticket's symbol field stays empty.
  await page.evaluate(() => {
    const leg = (symbol: string, side: 'buy' | 'sell') => ({ instrument: { symbol, instrumentType: 'Equity' as const, streamerSymbol: symbol }, side })
    ;(window as any).tasty.stage({ color: 'red', legs: [leg('MSFT', 'buy'), leg('FDX', 'sell')], replace: true })
  })
  await expect(ticket.legs).toContainText('FDX')
  await release('resolve AAPL')
  await page.waitForTimeout(300)
  await expect(ticket.legs).toContainText('MSFT')
  await expect(ticket.legs).toContainText('FDX')
  await expect(ticket.legs).not.toContainText('AAPL')
})

test('every symbol entered in the watchlist is added, whichever lookup answers first', async () => {
  const { page, watchlist, release } = await start({ resolve: ['AAP', 'F', 'NOPE'] })
  const added = () => page.evaluate(async () => (await (window as any).tasty.init()).boot.watchlists.lists[0].items.map((i: any) => i.symbol).slice(-3))
  for (const s of ['AAP', 'F', 'NOPE', 'FDX']) {
    await watchlist.input.fill(s)
    await watchlist.input.press('Enter')
  }
  await expect.poll(added).toContain('FDX')
  // Both answers arrive together, after a later one.
  await a.app.evaluate(() => {
    const { waiting } = (globalThis as any).__picker
    waiting['resolve AAP']()
    waiting['resolve F']()
  })
  await expect.poll(added).toEqual(['FDX', 'AAP', 'F'])
  await expect(watchlist.input).toHaveValue('')
  // An answer that comes while the start of the next one reads the same leaves it there.
  await watchlist.input.fill('AAP')
  await watchlist.input.press('Enter')
  await watchlist.input.pressSequentially('AAP')
  await release('resolve AAP')
  await expect.poll(added).toEqual(['FDX', 'AAP', 'F'])
  await page.waitForTimeout(300)
  await page.keyboard.type('L')
  await expect(watchlist.input).toHaveValue('AAPL')
  // One that cannot be added still says so.
  await release('resolve NOPE')
  await expect(watchlist.alert).toHaveText('Unknown symbol NOPE')
})

test('two slow Enters in linked panels: the later one wins, whichever answers first', async () => {
  const { page, ticket, chart, release } = await start({ resolve: ['AAPL', 'MSFT'] })
  await ticket.input.fill('AAPL')
  await ticket.input.press('Enter')
  await chart.input.fill('MSFT')
  await chart.input.press('Enter')
  await release('resolve AAPL')
  await page.waitForTimeout(300)
  await expect(ticket.legs).not.toContainText('AAPL')
  await expect(chart.input).toHaveValue('MSFT')
  await release('resolve MSFT')
  await expect(ticket.legs).toContainText('MSFT')
  await expect(ticket.input).toHaveValue('MSFT')
  await expect(chart.input).toHaveValue('MSFT')
})

test('picking the symbol a linked group already shows also drops a slow Enter', async () => {
  const { page, ticket, chart, release } = await start({ resolve: ['FDX'] })
  await chart.input.fill('AAPL')
  await chart.input.press('Enter')
  await expect(ticket.legs).toContainText('AAPL')
  await ticket.input.fill('FDX')
  await ticket.input.press('Enter')
  await chart.input.fill('AAPL')
  await chart.input.press('Enter')
  await page.waitForTimeout(300)
  await release('resolve FDX')
  await expect(ticket.input).toHaveValue('AAPL')
  await expect(chart.input).toHaveValue('AAPL')
  await expect(ticket.legs).toContainText('AAPL')
  await expect(ticket.legs).not.toContainText('FDX')
})

test('the later pick also wins across windows', async () => {
  const { page, ticket, release } = await start({ resolve: ['AAPL', 'MSFT'] })
  const popped = a.app.waitForEvent('window')
  await page.locator('.dv-groupview').filter({ has: page.locator('[data-panel="chart"]') }).locator('.dv-actions button[title^="Move to a new window"]').first().click()
  const w2 = await popped
  const chart = panel(w2, 'chart').locator('.symbol-input input').first()
  await ticket.input.fill('AAPL')
  await ticket.input.press('Enter')
  await chart.fill('MSFT')
  await chart.press('Enter')
  await release('resolve AAPL')
  await page.waitForTimeout(300)
  await expect(ticket.legs).not.toContainText('AAPL')
  await expect(chart).toHaveValue('MSFT')
  await release('resolve MSFT')
  await expect(ticket.legs).toContainText('MSFT')
  await expect(chart).toHaveValue('MSFT')
})

test('a slow click on a position never replaces a later Enter', async () => {
  const { page, ticket, release } = await start({ resolve: ['AAPL'] })
  await panel(page, 'positions').locator('tbody tr', { hasText: 'AAPL' }).first().locator('td').first().click()
  await ticket.input.fill('MSFT')
  await ticket.input.press('Enter')
  await expect(ticket.legs).toContainText('MSFT')
  await release('resolve AAPL')
  await page.waitForTimeout(300)
  await expect(ticket.input).toHaveValue('MSFT')
  await expect(ticket.legs).toContainText('MSFT')
})

test('a linked symbol landing in a focused, untouched box is replaced by typing, not added to', async () => {
  const { page, ticket, chart, release } = await start({ resolve: ['AAPL'] })
  await chart.input.fill('AAPL')
  await chart.input.press('Enter')
  await ticket.input.click()
  await release('resolve AAPL')
  await expect(ticket.input).toHaveValue('AAPL')
  await page.keyboard.type('FDX')
  await expect(ticket.input).toHaveValue('FDX')
  await ticket.input.press('Enter')
  await expect(ticket.legs).toContainText('FDX')
})

test('a linked symbol landing while another is being typed leaves the typed text alone', async () => {
  const { page, ticket, chart, release } = await start({ resolve: ['AAPL'] })
  await chart.input.fill('AAPL')
  await chart.input.press('Enter')
  await ticket.input.click()
  await page.keyboard.type('FD')
  await release('resolve AAPL')
  await expect(ticket.legs).toContainText('AAPL')
  await page.keyboard.type('X')
  await expect(ticket.input).toHaveValue('FDX')
  await expect(ticket.hi).toHaveText('FDX FedEx')
  await ticket.input.press('Enter')
  await expect(ticket.legs).toContainText('FDX')
  await expect(chart.input).toHaveValue('FDX')
})

test('text left without Enter gives way to the symbol that landed meanwhile', async () => {
  const { page, ticket, chart, release } = await start({ resolve: ['AAPL'] })
  await chart.input.fill('AAPL')
  await chart.input.press('Enter')
  await ticket.input.click()
  await page.keyboard.type('FD')
  await release('resolve AAPL')
  await expect(ticket.legs).toContainText('AAPL')
  await expect(ticket.input).toHaveValue('FD')
  await ticket.input.blur()
  await expect(ticket.input).toHaveValue('AAPL')
})

test('a symbol that landed while typing is shown on leaving, also when the box showed it before', async () => {
  const { page, ticket, chart, release } = await start({ resolve: ['AAPL', 'MSFT'] })
  const land = async (symbol: string, typed: string) => {
    await chart.input.fill(symbol)
    await chart.input.press('Enter')
    await ticket.input.click()
    await page.keyboard.type(typed)
    await release(`resolve ${symbol}`)
    await expect(ticket.legs).toContainText(symbol)
    await expect(ticket.input).toHaveValue(typed)
  }
  await ticket.input.fill('MSFT')
  await ticket.input.press('Enter')
  await release('resolve MSFT')
  await expect(ticket.legs).toContainText('MSFT')
  // AAPL lands while AAPL is typed, and Enter confirms it: the panel's symbol does not change again.
  await land('AAPL', 'AAPL')
  await ticket.input.press('Enter')
  await release('resolve AAPL')
  await expect(page.locator('[data-panel="ticket"] .symbol-input .spinner')).toHaveCount(0)
  await ticket.input.press('Tab')
  await expect(ticket.input).toHaveValue('AAPL')
  await land('MSFT', 'FDX')
  await ticket.input.press('Tab')
  await expect(ticket.input).toHaveValue('MSFT')
})

test('a symbol that landed while typing is shown on leaving, also when the text was erased', async () => {
  const { page, ticket, chart, release } = await start({ resolve: ['AAPL'] })
  await chart.input.fill('AAPL')
  await chart.input.press('Enter')
  await ticket.input.click()
  await page.keyboard.type('FD')
  await release('resolve AAPL')
  await expect(ticket.legs).toContainText('AAPL')
  await page.keyboard.press('Backspace')
  await page.keyboard.press('Backspace')
  await expect(ticket.input).toHaveValue('')
  await ticket.input.press('Tab')
  await expect(ticket.input).toHaveValue('AAPL')
})

test('what Escape throws away is acted on nowhere: every panel stays on its symbol, and the ticket orders what it shows', async () => {
  const { page, ticket, chart, watchlist } = await start()
  const box = (kind: string) => panel(page, kind).locator('.symbol-input input').first()
  const state = () =>
    page.evaluate(async () => {
      const t = (window as any).tasty
      return { links: Object.entries(await t.linkState()).map(([c, i]: any) => [c, i?.symbol]), added: (await t.init()).boot.watchlists.lists[0].items.length }
    })
  const resolved = () => a.app.evaluate(() => (globalThis as any).__picker.resolved as string[])
  await chart.input.fill('MSFT')
  await chart.input.press('Enter')
  await expect(ticket.legs).toContainText('MSFT')
  const price = panel(page, 'ticket').locator('.price-row input')
  await price.fill('1')
  // comparing on the chart has a picker of its own
  await chart.input.press('Escape')
  await panel(page, 'chart').locator('button[title^="Compare with"]').click()
  const before = await state()
  const compare = panel(page, 'chart').locator('.compare-input input')
  for (const [add, input, shows] of [
    ['', ticket.input, 'MSFT'],
    ['', chart.input, 'MSFT'],
    ['', compare, ''],
    ['', watchlist.input, ''],
    ['Option Chain', box('chain'), 'MSFT'],
    ['Time & Sales', box('timesales'), 'MSFT'],
    ['Vol Surface', box('surface'), 'MSFT']
  ] as const) {
    if (add) {
      await page.locator('.dv-actions button[title="Add panel"]').first().click()
      await page.locator('.add-menu').getByText(add, { exact: true }).click()
    }
    await input.click()
    await expect(input).toHaveValue(shows)
    // the list open with its row chosen by hand; then before there is a list
    await page.keyboard.type('FED')
    await expect(page.locator('.search-hits .hit.hi')).toHaveText('FDX FedEx')
    await input.press('ArrowDown')
    await input.press('Escape')
    await expect(page.locator('.search-hits')).toHaveCount(0)
    await expect(input).toHaveValue(shows)
    await input.press('Enter')
    await page.keyboard.type('FDX')
    await input.press('Escape')
    await expect(input).toHaveValue(shows)
    await input.blur()
    await expect(input).toHaveValue(shows)
  }
  await page.waitForTimeout(500)
  expect(await resolved()).not.toContain('FDX')
  expect(await state()).toEqual(before)
  await expect(panel(page, 'chart').locator('.compare-chip')).toHaveCount(0)
  await expect(ticket.legs).toContainText('MSFT')
  await price.fill('1')
  await panel(page, 'ticket').getByRole('button', { name: 'Review' }).click()
  await panel(page, 'ticket').getByRole('button', { name: /^Send/ }).click()
  const placed = () => page.evaluate(async () => (await (window as any).tasty.accountSnapshot()).orders.map((o: any) => o.underlying))
  await expect.poll(placed).toContain('MSFT')
  expect(await placed()).not.toContain('FDX')
})

test('Escape after an Enter that is still looked up: the ticket is for the symbol its box shows', async () => {
  const { page, ticket, release } = await start({ resolve: ['AAPL'] })
  await ticket.input.fill('AAPL')
  await ticket.input.press('Enter')
  await ticket.input.fill('FDX')
  await expect(ticket.hits).toHaveCount(1)
  await ticket.input.press('Escape')
  await release('resolve AAPL')
  await page.waitForTimeout(300)
  // the box and the order name the same one, not loaded, so nothing can be sent until a symbol is entered
  await expect(ticket.input).toHaveValue('AAPL')
  await expect(panel(page, 'ticket').locator('.quote-strip')).toHaveText('AAPLNot loaded')
  await expect(panel(page, 'ticket').getByRole('button', { name: 'Review' })).toBeDisabled()
  await expect(panel(page, 'ticket')).not.toContainText('FDX')
})

test('price alerts: Set saves the symbol the box shows, whatever was typed over it and thrown away', async () => {
  const { page, release } = await start({ resolve: ['AAPL'] })
  const alerts = () => page.evaluate(async () => (await (window as any).tasty.init()).boot.alerts.alerts.map((a: any) => `${a.symbol} ${a.price}`) as string[])
  await page.locator('.statusbar').getByRole('button', { name: 'Price alerts' }).click()
  const dialog = page.getByRole('dialog', { name: 'Price alerts' })
  const symbol = dialog.locator('.symbol-input input')
  const price = dialog.getByLabel('Alert price', { exact: true })
  const set = dialog.getByRole('button', { name: 'Set', exact: true })
  const words = dialog.locator('.alert-words')
  const hits = dialog.locator('.search-hits .hit')
  await symbol.fill('MSFT')
  await symbol.press('Enter')
  await expect(price).toBeFocused()

  await price.fill('4001')
  await expect(words).toContainText('MSFT')
  await symbol.click()
  await page.keyboard.type('AAPL')
  await expect(hits).toHaveCount(1)
  await symbol.press('Escape')
  await expect(hits).toHaveCount(0)
  await expect(symbol).toHaveValue('MSFT')
  await expect(words).toContainText('when MSFT trades at 4001.00')
  await set.click()
  await expect.poll(alerts).toEqual(['MSFT 4001'])

  // left without Enter, the box keeps the text while it is looked up. Escape then: what was pressed for is no longer there, and nothing is saved.
  await price.fill('4002')
  await symbol.click()
  await page.keyboard.type('AAPL')
  // no line about one symbol while the box says another
  await expect(words).not.toContainText('MSFT')
  await set.click()
  await expect(symbol).toHaveValue('AAPL')
  await symbol.click()
  await page.keyboard.type('FED')
  await expect(hits).toHaveCount(1)
  await symbol.press('Escape')
  await expect(symbol).toHaveValue('MSFT')
  await release('resolve AAPL')
  await expect(words).toHaveText(/^The symbol was changed\. Press Set again\./)
  await page.waitForTimeout(300)
  expect(await alerts()).toEqual(['MSFT 4001'])
  await expect(symbol).toHaveValue('MSFT')
  await set.click()
  await expect.poll(alerts).toEqual(['MSFT 4001', 'MSFT 4002'])

  // the same without Escape, and with a row chosen from the list: the symbol in the box is the one saved
  await price.fill('5001')
  await symbol.click()
  await page.keyboard.type('AAPL')
  await set.click()
  await expect(symbol).toHaveValue('AAPL')
  await release('resolve AAPL')
  await expect.poll(alerts).toHaveLength(3)
  await expect(symbol).toHaveValue('AAPL')
  await symbol.fill('MSFT')
  await symbol.press('Enter')
  await expect(price).toBeFocused()
  await price.fill('5002')
  await symbol.click()
  await page.keyboard.type('AAP')
  await hits.filter({ hasText: 'AAPL' }).click()
  await set.click()
  await expect(symbol).toHaveValue('AAPL')
  await release('resolve AAPL')
  await expect.poll(alerts).toHaveLength(4)
  expect((await alerts()).sort()).toEqual(['AAPL 5001', 'AAPL 5002', 'MSFT 4001', 'MSFT 4002'])

  // one nobody knows stays in the box, and its error is said; none is saved for the symbol before it
  await price.fill('5003')
  await symbol.click()
  await page.keyboard.type('NOPE')
  await set.click()
  await expect(words).toContainText('Unknown symbol NOPE')
  await expect(symbol).toHaveValue('NOPE')
  expect(await alerts()).toHaveLength(4)
})

test('Close pressed while a linked symbol is still loading keeps the closing order, also reviewed; a symbol picked after it clears it', async () => {
  const { page, ticket, chart, release } = await start({ resolve: ['MSFT', 'FDX', 'AAPL'] })
  const t = panel(page, 'ticket')
  const review = t.getByRole('button', { name: /^Review/ })
  const send = t.getByRole('button', { name: /^Send/ })
  const notice = t.locator('.ticket-notice')
  const aapl = panel(page, 'positions').locator('tbody tr', { hasText: /^AAPL/ }).first()
  const kept = async () => {
    await page.waitForTimeout(300) // nothing may happen
    await expect(ticket.input).toHaveValue('AAPL')
    await expect(notice).toHaveCount(0)
  }
  // entered in another panel
  await chart.input.fill('MSFT')
  await chart.input.press('Enter')
  await aapl.getByRole('button', { name: 'Close' }).click()
  await expect(review).toContainText('SELL TO CLOSE 100 AAPL')
  await release('resolve AAPL')
  await release('resolve MSFT')
  await expect(page.locator('.dv-tab', { hasText: /^MSFT/ })).toBeVisible()
  await kept()
  await expect(review).toContainText('SELL TO CLOSE 100 AAPL')

  // the next symbol is newer than the close, as before
  await chart.input.fill('FDX')
  await chart.input.press('Enter')
  await release('resolve FDX')
  await expect(ticket.input).toHaveValue('FDX')
  await expect(notice).toContainText('The linked symbol changed to FDX: the closing order for AAPL was cleared.')

  // from another window, and the order reviewed before the answer comes
  const group = page.locator('.dv-groupview').filter({ has: panel(page, 'chart') })
  const [pop] = await Promise.all([a.app.waitForEvent('window'), group.getByRole('button', { name: 'Move to a new window' }).click()])
  const far = panel(pop, 'chart').locator('.symbol-input input').first()
  await far.fill('MSFT')
  await far.press('Enter')
  await expect.poll(() => a.app.evaluate(() => 'resolve MSFT' in (globalThis as any).__picker.waiting)).toBe(true)
  await aapl.getByRole('button', { name: 'Close' }).click()
  await release('resolve AAPL')
  await review.click()
  await expect(send).toBeVisible()
  await release('resolve MSFT')
  await expect(pop.locator('.dv-tab', { hasText: /^MSFT/ })).toBeVisible()
  await kept()
  await expect(send).toBeVisible()
  expect(await page.evaluate(async () => (await window.tasty.intents()).map((i) => i.outcome))).toEqual(['reviewed'])

  // a row of the watchlist needs no lookup: picked after Close, it clears the reviewed order too
  const rows = panel(page, 'watchlist').locator('canvas.grid-canvas')
  const at = await rows.evaluate((el: any) => {
    const css = getComputedStyle(el)
    const r = Array.from({ length: el.__grid.rowCount() }, (_, i) => el.__grid.getRow(i).symbol).findIndex((s) => s !== 'MSFT' && s !== 'AAPL')
    return { x: 20, y: parseFloat(css.getPropertyValue('--grid-head')) + (r + 0.5) * parseFloat(css.getPropertyValue('--grid-row')) }
  })
  await rows.click({ position: at })
  await expect(notice).toContainText('the closing order for AAPL was cleared')
  await expect(send).toHaveCount(0)
  expect(await page.evaluate(async () => (await window.tasty.intents()).filter((i) => i.dispatch !== undefined))).toEqual([])
})

test('an order put in the ticket while a linked symbol is still loading stays, also reviewed; a symbol picked after it takes its place', async () => {
  const { page, ticket, release } = await start({ resolve: ['MSFT', 'FDX'] })
  const t = panel(page, 'ticket')
  const chain = panel(page, 'chain')
  const symbol = chain.locator('.symbol-input input').first()
  const review = t.getByRole('button', { name: /^Review/ })
  const send = t.getByRole('button', { name: /^Send/ })
  const ask = (text: string) => symbol.fill(text).then(() => symbol.press('Enter'))
  await (await a.app.browserWindow(page)).evaluate((window) => {
    const { Menu } = process.getBuiltinModule('node:module').createRequire(process.cwd() + '/')('electron')
    const item = Menu.getApplicationMenu().items.flatMap((m: any) => m.submenu?.items ?? []).find((i: any) => i.label === 'Option Chain')
    item.click({}, window, window.webContents)
  })
  /** The chain has the options of that symbol. */
  const shows = (text: string) =>
    expect.poll(() => chain.locator('canvas.grid-canvas').evaluate((el: any) => (el.__grid?.rowCount() ? el.__grid.getRow(0).call.split(' ')[0] : ''))).toBe(text)
  const kept = async (option: string) => {
    await shows('MSFT')
    await page.waitForTimeout(300) // nothing may happen
    await expect(ticket.input).toHaveValue(nameOfSymbol(option))
  }
  await ask('AAPL')
  await shows('AAPL')
  // a price clicked in the chain that is still there
  await ask('MSFT')
  const call = await clickOption(page, chain, 'cAsk')
  expect(call.symbol).toMatch(/^AAPL/)
  await expect(ticket.input).toHaveValue(nameOfSymbol(call.symbol))
  await release('resolve MSFT')
  await kept(call.symbol)
  await expect(review).toContainText(/BUY 1 AAPL/)

  // the next symbol is newer than the order, as before
  await ask('FDX')
  await release('resolve FDX')
  await expect(ticket.input).toHaveValue('FDX')

  // reviewed before the answer comes
  await ask('AAPL')
  await expect(ticket.input).toHaveValue('AAPL')
  await shows('AAPL')
  await ask('MSFT')
  const put = await clickOption(page, chain, 'pAsk')
  expect(put.symbol).toMatch(/^AAPL/)
  await review.click()
  await expect(send).toBeVisible()
  await release('resolve MSFT')
  await kept(put.symbol)
  await expect(send).toBeVisible()
  const intents = () => page.evaluate(async () => (await window.tasty.intents()).map((i) => [i.outcome, i.dispatch]))
  expect(await intents()).toEqual([['reviewed', undefined]])

  // a symbol picked now takes the place of the reviewed order too
  await ask('FDX')
  await release('resolve FDX')
  await expect(ticket.input).toHaveValue('FDX')
  await expect(send).toHaveCount(0)
  expect((await intents()).filter(([, dispatch]) => dispatch !== undefined)).toEqual([])
})

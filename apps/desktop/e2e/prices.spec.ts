import { expect, test, type Locator } from '@playwright/test'
import { startSimServer } from '../scripts/sim-server.mjs'
import { expectConnected, launch, panel, pickSymbol, showTab, type Launched } from './app'

test('missing prices: positions and fills keep quantities and hide unknown prices', async () => {
  const server = await startSimServer({ preload: '../server/tests/missingPrices.ts' })
  try {
    const app = await launch({ server })
    try {
      const { page } = app
      await expectConnected(page)
      await showTab(page, 'Positions')
      const pos = panel(page, 'positions')
      const cells = (symbol: string) => pos.locator('tbody tr', { hasText: symbol }).locator('td')
      // Its day is known from tastytrade's own day basis, without what was paid.
      await expect(cells('AAPL')).toHaveText(['AAPL', '100', /\d\.\d\d$/, '—', /\d\.\d\d$/, '—', /\d+\.\d\d/, '100', 'Close'])
      await expect(cells('NVDA')).toHaveText([/NVDA/, '-2', /^-[\d,]+\.\d\d$/, '—', '—', '—', /\d+\.\d\d/, /\d/, 'Close'])
      await expect(cells('SPY').nth(5)).toHaveText('690.00')
      await expect(cells('SPY').nth(3)).toHaveText(/\d/)
      await expect(pos.locator('.totals.not-current')).toHaveAttribute('title', /AAPL \(average cost\)/)
      await expect(page.locator('.titlebar .not-current')).toHaveCount(2)
      await expect(pos.locator('.totals')).not.toHaveAttribute('title', /SPY|ES/)
      await showTab(page, 'Account')
      await expect(panel(page, 'account').locator('.not-current')).toHaveCount(2)
      await showTab(page, 'Orders')
      const orders = panel(page, 'orders')
      await orders.getByText('Filled', { exact: true }).click()
      const price = (symbol: string) => orders.locator('tbody tr', { hasText: symbol }).locator('td.status + td')
      await expect(price('AMD')).toHaveText('—')
      await expect(price('SPY')).toHaveText('690.00')

      const chart = panel(page, 'chart')
      const lines = () => chart.locator('.chart-canvas').evaluate((el: any) => el.__engine.positions.map((p: { price: number }) => p.price))
      await pickSymbol(chart, 'SPY')
      await expect.poll(lines).toEqual([690])
      await pickSymbol(chart, 'AAPL')
      await expect.poll(lines).toEqual([])

      await page.locator('.dv-actions button[title="Add panel"]').nth(1).click()
      await page.locator('.add-menu').getByText('Option Chain').click()
      const chain = panel(page, 'chain')
      await pickSymbol(chain, 'NVDA')
      const grid = chain.locator('canvas.grid-canvas')
      await expect.poll(() => grid.evaluate((el: any) => el.__grid?.getRow(0)?.put)).toMatch(/^NVDA /)
      await chain.locator('.exp-strip button').nth(2).click()
      const labels = () => grid.evaluate((el: any) => Array.from({ length: el.__grid.rowCount() }, (_, i) => el.__grid.describe(i)))
      await expect.poll(labels).toContain('Short 2 put, opened at —')
    } finally {
      await app.close()
    }
  } finally {
    await server.stop()
  }
})

test('missing multiplier keeps the option mark but hides P&L and delta', async () => {
  const server = await startSimServer({ preload: '../server/tests/missingMultiplier.ts' })
  try {
    const app = await launch({ server })
    try {
      await expectConnected(app.page)
      await showTab(app.page, 'Positions')
      const pos = panel(app.page, 'positions')
      const cells = (strike: string) => pos.locator('tbody tr', { hasText: strike }).locator('td')
      await expect(cells('675C')).toHaveText([/675C/, '2', /\d/, /\d/, /\d/, '22.05', /\d/, /\d/, 'Close'])
      await expect(cells('670C')).toHaveText([/670C/, '2', '—', '—', '—', '22.05', /\d/, '—', 'Close'])
      await expect(pos.locator('.totals.not-current')).toHaveAttribute('title', /670C \(contract size\)/)
    } finally {
      await app.close()
    }
  } finally {
    await server.stop()
  }
})

test.describe('ticket prices', () => {
  let a: Launched
  test.afterEach(() => a.close())

  test('Limit price: a space is empty, and zero or text that is no plain price is refused, never guessed', async () => {
    a = await launch()
    const { page } = a
    await expectConnected(page)
    const ticket = panel(page, 'ticket')
    await pickSymbol(ticket, 'AAPL')
    const price = ticket.locator('.price-row input')
    const action = ticket.locator('.ticket-actions button')
    await expect(price).toHaveAttribute('placeholder', /[1-9]/)
    await ticket.getByRole('button', { name: 'Sell', exact: true }).click()
    await price.click()
    await page.keyboard.type(' ')
    await expect(action).toContainText(/LMT [1-9]/)
    await page.keyboard.press('Enter')
    await expect(ticket.getByRole('button', { name: /^Send/ })).toContainText(/LMT [1-9]/)
    await expect(price).toHaveValue(/^[1-9]/)
    for (const bad of ['0', '0.00', '1e3', '0x10', '-5', '+5', '1 2', '.']) {
      await price.fill(bad)
      await expect(action, bad).toBeDisabled()
      await expect(action, bad).toContainText('Enter a valid limit price')
    }
  })

  test('a comma that can stand for thousands is refused in every price box, typed or pasted, and is a decimal sign otherwise', async () => {
    a = await launch()
    const { page } = a
    await expectConnected(page)
    const ticket = panel(page, 'ticket')
    await pickSymbol(ticket, 'MSFT')
    await ticket.getByRole('button', { name: 'Sell', exact: true }).click()
    const action = ticket.locator('.ticket-actions button')
    const box = (label: string) => ticket.locator('label', { hasText: label }).locator('input.num')
    const enter = async (input: Locator, text: string, paste: boolean) => {
      await input.click()
      // a paste comes in one piece
      await (paste ? page.keyboard.insertText(text) : page.keyboard.type(text))
    }
    const refuses = async (input: Locator) => {
      for (const paste of [false, true])
        for (const text of ['1,234', '1,230', '1,234.50', '1,234,567']) {
          await enter(input, text, paste)
          await expect(input).toHaveValue(text)
          await expect(input).toHaveAttribute('aria-invalid', 'true')
          await expect(action, text).toBeDisabled()
          await expect(action, text).toContainText('Use a point for decimals')
        }
    }
    const limit = ticket.locator('.price-row input')
    await refuses(limit)
    for (const [text, read] of [['0,65', 'LMT 0.65'], ['12,5', 'LMT 12.50']] as const) {
      await enter(limit, text, false)
      await expect(action).toContainText(read)
      await expect(action).toBeEnabled()
    }
    // no price and no quantity: no cost, instead of "NaN debit"
    await enter(limit, '1,234', false)
    await ticket.getByLabel('Quantity').fill('')
    await expect(ticket.locator('.facts dd').first()).toHaveText('—')
    await ticket.getByLabel('Quantity').fill('1')
    await limit.fill('600')

    await ticket.getByText('Attach take-profit').click()
    for (const label of ['Take profit', 'Stop loss']) {
      await refuses(box(label))
      await box(label).fill('')
    }
    await ticket.getByText('Attach take-profit').click()
    await ticket.getByLabel('Order type').selectOption('Stop')
    await refuses(box('Stop trigger'))
    await enter(box('Stop trigger'), '12,5', false)
    await expect(action).toContainText('STP 12.50')
  })

  test('Bid and Ask on a spread: Bid is the lower price and Ask the higher, for a debit and for a credit', async () => {
    a = await launch()
    const { page } = a
    await expectConnected(page)
    const ticket = panel(page, 'ticket')
    const price = ticket.locator('.price-row input')
    const action = ticket.locator('.ticket-actions button')
    for (const side of ['buy', 'sell'] as const) {
      await page.evaluate(async (side) => {
        const t = (window as any).tasty
        const chain = await t.chain(await t.resolve('SPY'))
        const exp = chain.expirations[1]
        // one leg deep in the money: its quote is wide, so Bid and Ask are more than a tick apart
      const at = Math.floor(exp.strikes.length / 2)
        const leg = (n: number, side: string) => ({ instrument: { symbol: exp.strikes[n].call, streamerSymbol: exp.strikes[n].callStreamer, instrumentType: chain.instrumentType, underlying: 'SPY', tickSizes: exp.tickSizes ?? chain.tickSizes, multiplier: 100 }, side, ratio: 1 })
        t.stage({ color: 'red', replace: true, legs: [leg(at - 15, side), leg(at, side === 'buy' ? 'sell' : 'buy')] })
      }, side)
      await expect(action).toContainText(side === 'buy' ? ' DB · ' : ' CR · ')
      await expect(price).not.toHaveAttribute('placeholder', '0.00')
      // both read off one set of quotes: they move between two clicks otherwise
      const [bid, ask] = await ticket.evaluate(async (el) => {
        const press = async (name: string) => {
          ;[...el.querySelectorAll<HTMLElement>('.chips button')].find((b) => b.textContent === name)!.click()
          await new Promise((r) => requestAnimationFrame(() => r(null)))
          return Number(el.querySelector<HTMLInputElement>('.price-row input')!.value)
        }
        return [await press('Bid'), await press('Ask')]
      })
      expect(bid, side).toBeGreaterThan(0)
      expect(ask, side).toBeGreaterThan(bid!)
      await expect(action).toContainText(side === 'buy' ? ' DB · ' : ' CR · ')
    }
  })
})

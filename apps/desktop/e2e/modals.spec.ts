import { expect, test, type Page } from '@playwright/test'
import { expectConnected, launch, panel, pickSymbol, placeOrder, type Launched, type TestHooks } from './app'

// Dialogs and the keyboard, against a simulator server. A key acts only on the
// button that has focus, and nothing behind an open dialog hears it. What
// counts is what was sent on to the simulator, not what the screen says.

let a: Launched
test.afterEach(async () => {
  await a?.close()
})

/** Launch and connect; the server dialog that greets an unpaired profile may still be open. */
async function start() {
  a = await launch()
  await expectConnected(a.page)
  const greeting = a.page.locator('.server-dialog')
  if (await greeting.count()) await greeting.getByRole('button', { name: /^(Close|Cancel)$/ }).click()
  await expect(greeting).toHaveCount(0)
  return a.page
}

const ACCT = '5WT00001'
const hooks = <T>(fn: (t: TestHooks) => T) => a.app.evaluate((_e, src) => new Function('t', `return (${src})(t)`)((globalThis as any).__tastyTest), fn.toString()) as Promise<T>
const prompts = () => hooks((t) => t.prompts.length)
const order = (symbol: string, price: number, quantity = 1) => ({ orderType: 'Limit', timeInForce: 'Day', price, priceEffect: 'Debit', legs: [{ instrumentType: 'Equity', symbol, quantity, action: 'Buy to Open' }] })

/** Order actions that went on to the simulator, by kind. */
const sent = (page: Page) =>
  page.evaluate(async () => {
    const n: Record<string, number> = { place: 0, replace: 0, cancel: 0 }
    for (const i of await (window as any).tasty.intents()) if (i.dispatch !== undefined) n[i.operation] = (n[i.operation] ?? 0) + 1
    return n
  })
/** Give anything wrongly sent the time to arrive. */
const settled = (page: Page) => page.waitForTimeout(800)
const focused = (page: Page) => page.evaluate(() => document.activeElement?.textContent ?? '')

/** A working AAPL buy on the chart; `drag` moves its line, `cancel` clicks its ×. */
async function chartOrder(page: Page) {
  const chart = panel(page, 'chart')
  await pickSymbol(chart, 'AAPL')
  const canvas = chart.locator('.chart-canvas')
  const engine = <T, A>(fn: (e: any, arg: A) => T, arg: A) => canvas.evaluate((el, [src, x]) => new Function('e', 'x', `return (${src})(e, x)`)((el as any).__engine, x), [fn.toString(), arg] as const) as Promise<T>
  await expect(chart.locator('.overlay-note')).toHaveCount(0, { timeout: 20_000 })
  await expect.poll(() => engine((e) => e.series.length, 0), { timeout: 20_000 }).toBeGreaterThan(50)
  await expect.poll(() => engine((e) => (e.hitTest(0, 0), e.mainPane.height), 0)).toBeGreaterThan(50)
  const price = await engine((e) => Math.round(Math.min(e.mainScale.fromY(e.mainPane.top + e.mainPane.height * 0.8), e.series.close[e.series.length - 1] * 0.995) * 100) / 100, 0)
  expect((await placeOrder(page, order('AAPL', price, 3))).ok).toBe(true)
  await expect.poll(() => engine((e, p) => e.hitTest(100, e.mainScale.toY(p)).kind, price)).toBe('order')
  const spot = async () => {
    const b = (await canvas.boundingBox())!
    return { x: b.x, y: b.y + (await engine((e, p) => e.mainScale.toY(p), price)) }
  }
  return {
    async drag() {
      const { x, y } = await spot()
      await page.mouse.move(x + 100, y)
      await page.mouse.down()
      await page.mouse.move(x + 100, y + 30, { steps: 6 })
      await page.mouse.up()
      const dialog = page.getByRole('alertdialog', { name: 'Change order price?' })
      await expect(dialog.locator('.frozen-change')).toBeVisible()
      return dialog
    },
    async cancel() {
      const { x, y } = await spot()
      const dx = await engine((e, p) => {
        const yy = e.mainScale.toY(p)
        for (let i = e.plotWidth - 4; i > e.plotWidth - 60; i--) if (e.hitTest(i, yy).kind === 'order-cancel') return i
        return -1
      }, price)
      expect(dx).toBeGreaterThan(0)
      await page.mouse.click(x + dx, y)
      const dialog = page.getByRole('alertdialog', { name: 'Cancel order?' })
      await expect(dialog).toBeVisible()
      return dialog
    }
  }
}

/** Reviewed MSFT ticket, one press on Send away from an order. */
async function reviewedTicket(page: Page) {
  const ticket = panel(page, 'ticket')
  await pickSymbol(ticket, 'MSFT')
  await expect(ticket.locator('.legs')).toContainText('MSFT')
  await ticket.locator('.price-row input').fill('1')
  await ticket.getByRole('button', { name: 'Review' }).click()
  const send = ticket.getByRole('button', { name: /^Send/ })
  await expect(send).toBeVisible()
  return { ticket, send }
}

/** Let an agent place orders with approval; returns how it asks for one (a real call to the server's MCP endpoint). */
async function agent(page: Page) {
  await page.evaluate(async (acct) => {
    const t = (window as any).tasty
    const { settings } = await t.agentStatus()
    await t.updateAgent({ enabled: true, requireApproval: true, accounts: [acct], permissions: { ...settings.permissions, 'orders:place': true } })
    await t.copyAgent('token')
  }, ACCT)
  const token = await a.app.evaluate(({ clipboard }) => clipboard.readText())
  const call = async (name: string, args: unknown) => {
    const r = await fetch(`${a.server.url}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
    })
    return (await r.json()).result.content[0].text as string
  }
  return async (symbol: string) => {
    const { intentId } = JSON.parse(await call('preview_order', { accountNumber: ACCT, order: order(symbol, 1) }))
    return { answer: call('place_order', { intentId, accountNumber: ACCT }).catch(() => 'closed') }
  }
}

test('chart: Keep has the first focus, and Enter, Space or Escape there send nothing', async () => {
  const page = await start()
  const line = await chartOrder(page)
  const n = await prompts()
  for (const open of [line.drag, line.cancel])
    for (const key of ['Enter', 'Space', 'Escape']) {
      const dialog = await open()
      if (key !== 'Escape') await dialog.getByRole('button', { name: 'Keep' }).focus()
      await page.keyboard.press(key)
      await expect(dialog).toHaveCount(0)
      await settled(page)
      expect(await sent(page), `${key} on Keep`).toEqual({ place: 1, replace: 0, cancel: 0 })
    }
  expect(await prompts()).toBe(n)

  const dialog = await line.drag()
  await expect(dialog.getByRole('button', { name: 'Keep' })).toBeFocused()
  // Tab stays inside the dialog.
  for (let i = 0; i < 5; i++) {
    await page.keyboard.press('Tab')
    expect(await page.evaluate(() => !document.activeElement?.closest('.desk'))).toBe(true)
  }
  // On the button that changes the order, Enter changes it: once, after Touch ID.
  await dialog.getByRole('button', { name: /^Change to/ }).focus()
  await page.keyboard.press('Enter')
  await expect(dialog).toHaveCount(0)
  expect(await sent(page)).toEqual({ place: 1, replace: 1, cancel: 0 })
  expect(await prompts()).toBe(n + 1)
  // Focus is back on the chart.
  expect(await page.evaluate(() => !!document.activeElement?.closest('.chart-canvas'))).toBe(true)
})

test('chart: a key held since before the dialog opened does nothing', async () => {
  const page = await start()
  const line = await chartOrder(page)
  for (const key of ['Enter', 'Space']) {
    await page.keyboard.down(key)
    const dialog = await line.cancel()
    for (let i = 0; i < 4; i++) await page.keyboard.down(key)
    await page.keyboard.up(key)
    await settled(page)
    expect((await sent(page)).cancel).toBe(0)
    await expect(dialog).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(dialog).toHaveCount(0)
  }
})

test('chart: once a change is being sent, Escape does not pretend it was kept', async () => {
  const page = await start()
  const line = await chartOrder(page)
  const dialog = await line.drag()
  await hooks((t) => (t.auth = 'wait'))
  const n = await prompts()
  await dialog.getByRole('button', { name: /^Change to/ }).click()
  await expect.poll(prompts).toBe(n + 1)
  await page.keyboard.press('Escape')
  await expect(dialog).toBeVisible()
  await hooks((t) => t.settle!(false))
  await expect(dialog).toHaveCount(0)
  expect((await sent(page)).replace).toBe(0)
})

test('lock screen: Enter unlocks and never reaches the dialog underneath', async () => {
  const page = await start()
  const line = await chartOrder(page)
  const dialog = await line.drag()
  await hooks((t) => (t.auth = 'wait'))
  const n = await prompts()
  await hooks((t) => t.lockNow())
  await expect(page.locator('.lock-screen')).toBeVisible()
  await expect(dialog).toBeHidden()
  await page.keyboard.press('Enter')
  await expect.poll(prompts).toBe(n + 1)
  expect(await hooks((t) => t.prompts.at(-1))).toBe('unlock Tasty Desk')
  await hooks((t) => t.settle!(true))
  await expect(page.locator('.lock-screen')).toHaveCount(0)
  // The dialog is still there, unanswered, with Keep focused.
  await expect(dialog.getByRole('button', { name: 'Keep' })).toBeFocused()
  await settled(page)
  expect((await sent(page)).replace).toBe(0)
  expect(await prompts()).toBe(n + 1)
})

test('agent approval: arriving in the middle of a keypress on Send, it neither sends the ticket nor approves', async () => {
  const page = await start()
  const ask = await agent(page)
  const { send } = await reviewedTicket(page)
  const n = await prompts()
  const modal = page.locator('.approval')
  const cdp = await page.context().newCDPSession(page)
  const enter = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }

  // Enter goes down on Send; the approval opens before the key's character arrives, and the key stays held.
  await send.focus()
  await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...enter })
  const { answer } = await ask('NVDA')
  await expect(modal).toBeVisible()
  await cdp.send('Input.dispatchKeyEvent', { type: 'char', text: '\r', ...enter })
  for (let i = 0; i < 20; i++) {
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', text: '\r', autoRepeat: true, ...enter })
    await page.waitForTimeout(50)
  }
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...enter })
  // Pressed again at once, and ⌘↵ for the ticket: still the same burst.
  await page.keyboard.press('Enter')
  await page.keyboard.press('Meta+Enter')
  await page.keyboard.press('Space')
  await settled(page)
  expect(await sent(page)).toEqual({ place: 0, replace: 0, cancel: 0 })
  expect(await prompts()).toBe(n)
  await expect(modal).toBeVisible()

  // Once the keys are quiet, Reject has the focus and the ticket gets it back afterwards.
  await expect(modal.getByRole('button', { name: 'Reject' })).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(modal).toHaveCount(0)
  expect(await answer).toMatch(/reject/i)
  await expect(send).toBeFocused()
  await settled(page)
  expect(await sent(page)).toEqual({ place: 0, replace: 0, cancel: 0 })
})

test('agent approval: Space held on Send while it opens sends nothing, and the ticket behind it gets no keys', async () => {
  const page = await start()
  const ask = await agent(page)
  const { ticket, send } = await reviewedTicket(page)
  const modal = page.locator('.approval')
  await send.focus()
  await page.keyboard.down('Space')
  const { answer } = await ask('NVDA')
  await expect(modal).toBeVisible()
  await page.keyboard.up('Space')
  // The desk behind takes no focus, by key or by script.
  await ticket.locator('.price-row input').evaluate((e: HTMLElement) => e.focus())
  await page.keyboard.press('Meta+Enter')
  await settled(page)
  expect((await sent(page)).place).toBe(0)
  // Approving takes the Approve button itself, and places the agent's order only.
  await modal.getByRole('button', { name: 'Approve' }).focus()
  await page.keyboard.press('Enter')
  await expect(modal).toHaveCount(0)
  expect(await answer).toMatch(/accepted/)
  expect((await sent(page)).place).toBe(1)
})

test('agent approval: a double click or a held Enter on Approve answers one request, never the next one', async () => {
  const page = await start()
  const ask = await agent(page)
  const modal = page.locator('.approval')
  const approve = modal.getByRole('button', { name: 'Approve' })
  // Touch ID "once per unlock": no prompt stands between a second press and the second order.
  await page.evaluate(() => (window as any).tasty.updateLock({ orderAuth: 'unlock' }))
  for (const [i, press] of (['double click', 'held Enter'] as const).entries()) {
    const first = await ask('NVDA')
    await expect(modal).toContainText('NVDA')
    const second = await ask('MSFT')
    await expect(modal).toContainText('1 more waiting')
    if (press === 'double click') await approve.dblclick()
    else {
      await page.waitForTimeout(700) // past the quiet time of a card that just opened
      await approve.focus()
      for (let n = 0; n < 12; n++) {
        await page.keyboard.down('Enter')
        await page.waitForTimeout(80)
      }
      await page.keyboard.up('Enter')
    }
    expect(await first.answer, press).toMatch(/accepted/)
    await settled(page)
    expect((await sent(page)).place, press).toBe(i + 1)
    await expect(modal).toContainText('MSFT')
    await expect(modal.getByRole('button', { name: 'Reject' })).toBeFocused()
    await page.keyboard.press('Escape')
    expect(await second.answer).toMatch(/reject/i)
    await expect(modal).toHaveCount(0)
  }
})

test('agent approval: the Touch ID prompt says what is approved; declining it leaves the request open', async () => {
  const page = await start()
  const ask = await agent(page)
  await hooks((t) => (t.auth = 'wait'))
  const n = await prompts()
  const { answer } = await ask('NVDA')
  const modal = page.locator('.approval')
  await modal.getByRole('button', { name: 'Approve' }).click()
  await expect.poll(prompts).toBe(n + 1)
  expect(await hooks((t) => t.prompts.at(-1))).toMatch(/^approve an agent's order action: .*Buy to Open 1 NVDA.*Limit \$1\.00/)
  await expect(modal.getByRole('button', { name: 'Waiting…' })).toBeDisabled()
  await expect(modal.getByRole('button', { name: 'Reject' })).toBeDisabled()
  await hooks((t) => t.settle!(false))
  await expect(modal.locator('.error-box')).toContainText('Touch ID was cancelled')
  expect((await sent(page)).place).toBe(0)
  await modal.getByRole('button', { name: 'Reject' }).click()
  expect(await answer).toMatch(/reject/i)
  expect((await sent(page)).place).toBe(0)
})

test('server and agent dialogs: the desk behind takes no keys, Escape closes, focus returns', async () => {
  const page = await start()
  const { send } = await reviewedTicket(page)
  for (const [opener, dialog] of [
    ['.statusbar .env', '.server-dialog'],
    ['.statusbar .agents-btn', '.agent-dialog']
  ]) {
    await page.locator(opener).click()
    await expect(page.locator(dialog)).toBeVisible()
    await send.evaluate((e: HTMLElement) => e.focus())
    await page.keyboard.press('Enter')
    for (let i = 0; i < 40; i++) {
      await page.keyboard.press('Tab')
      expect(await page.evaluate(() => !!document.activeElement?.closest('.desk') && !document.activeElement.closest('.modal')), await focused(page)).toBe(false)
    }
    await page.keyboard.press('Escape')
    await expect(page.locator(dialog)).toHaveCount(0)
    await expect(page.locator(opener)).toBeFocused()
  }
  await settled(page)
  expect((await sent(page)).place).toBe(0)
})

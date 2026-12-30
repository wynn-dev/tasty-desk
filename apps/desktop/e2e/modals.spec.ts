import { expect, test, type Locator, type Page } from '@playwright/test'
import { confirmCancel, expectConnected, launch, openResults, panel, pickSymbol, placeOrder, results, showTab, type LaunchOptions, type Launched, type TestHooks } from './app'
import { startSimServer } from '../scripts/sim-server.mjs'

// Dialogs and the keyboard, against a simulator server. A key acts only on the
// button that has focus, and nothing behind an open dialog hears it. What
// counts is what was sent on to the simulator, not what the screen says.

let a: Launched
test.afterEach(async () => {
  await a?.close()
})

/** Launch and connect; Settings, which greets an unpaired profile may still be open. */
async function start(opts?: LaunchOptions) {
  a = await launch(opts)
  await expectConnected(a.page)
  const greeting = a.page.locator('.settings')
  if (await greeting.count()) await greeting.getByRole('button', { name: 'Close' }).click()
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

type Reply = 'sent' | 'refused' | 'unknown' | 'failed'
/**
 * Hold the server's answer to the next `method`. `sent`: the call goes through
 * and its real answer is held; the others never reach the server, and answer
 * so. Returns a wait for the held call, and what lets its answer in.
 */
async function hold(method: string, reply: Reply) {
  await a.app.evaluate(
    (_e, [method, reply]) => {
      const g = globalThis as any
      const c = g.__tastyTest.client()
      const call = c.call
      g.__held ??= {}
      delete g.__held[method]
      c.call = async (m: string, ...args: any[]) => {
        if (m !== method || g.__held[method]) return call.call(c, m, ...args)
        let release = () => {}
        const released = new Promise<void>((r) => (release = r))
        g.__held[method] = { ready: false, release }
        const answer = reply === 'sent' ? await call.call(c, m, ...args) : reply === 'failed' ? undefined : { ...(await call.call(c, 'intents.get', { intentId: args[0].intentId })), outcome: reply === 'refused' ? 'denied' : 'unknown' }
        g.__held[method].ready = true
        await released
        if (reply === 'failed') throw new Error('No answer (test)')
        return answer
      }
    },
    [method, reply] as const
  )
  return {
    held: () => expect.poll(() => a.app.evaluate((_e, m) => !!(globalThis as any).__held[m]?.ready, method)).toBe(true),
    release: () => a.app.evaluate((_e, m) => (globalThis as any).__held[m].release(), method)
  }
}
/** No button here looks available while pressing it would do nothing. */
async function expectAllDisabled(scope: Locator, why?: string) {
  const buttons = await scope.getByRole('button').all()
  expect(buttons.length).toBeGreaterThan(0)
  for (const b of buttons) await expect(b, why).toBeDisabled({ timeout: 2000 })
}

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
    // A result above the desk may just have moved the chart: it resizes in the next frame, and the hit test lays it out.
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))
    const b = (await canvas.boundingBox())!
    return { x: b.x, y: b.y + (await engine((e, p) => (e.hitTest(0, 0), e.mainScale.toY(p)), price)) }
  }
  return {
    async drag(reviewed = true) {
      const dialog = page.getByRole('alertdialog', { name: 'Change order price?' })
      // a quote may rescale the chart between the look and the press, which then misses the line
      await expect(async () => {
        const { x, y } = await spot()
        await page.mouse.move(x + 100, y)
        await page.mouse.down()
        await page.mouse.move(x + 100, y + 30, { steps: 6 })
        await page.mouse.up()
        await expect(dialog).toBeVisible({ timeout: 2000 })
      }).toPass({ timeout: 15_000 })
      if (reviewed) await expect(dialog.locator('.frozen-change')).toBeVisible()
      return dialog
    },
    async cancel() {
      const { x, y } = await spot()
      // The × can be hit once the chart has painted the line.
      let dx = -1
      await expect
        .poll(async () => {
          dx = await engine((e, p) => {
            const yy = e.mainScale.toY(p)
            for (let i = e.plotWidth - 4; i > e.plotWidth - 60; i--) if (e.hitTest(i, yy).kind === 'order-cancel') return i
            return -1
          }, price)
          return dx
        })
        .toBeGreaterThan(0)
      await page.mouse.click(x + dx, y)
      const dialog = page.getByRole('alertdialog', { name: 'Cancel this order?' })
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
    await t.updateAgent({ enabled: true, requireApproval: true, accounts: { [acct]: true }, permissions: { ...settings.permissions, 'orders:place': true } })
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

test('chart: Keep works until the change or cancel is sent, then nothing can be pressed until the reply, whatever it is', async () => {
  const page = await start()
  const line = await chartOrder(page)
  const keep = (d: Locator) => d.getByRole('button', { name: 'Keep' })

  // While the review loads, and after it failed, Keep keeps.
  for (const failed of [false, true]) {
    const review = await hold('orders.preview', 'failed')
    const dialog = await line.drag(false)
    await review.held()
    if (failed) {
      await review.release()
      await expect(dialog).toContainText('No answer (test)')
    }
    await keep(dialog).click()
    await expect(dialog).toHaveCount(0)
    if (!failed) await review.release()
  }

  const inFlight = async (dialog: Locator, confirm: RegExp | string, method: string, reply: Reply, asksAgain = false) => {
    const answer = await hold(method, reply)
    await dialog.getByRole('button', { name: confirm }).click()
    await answer.held()
    await expectAllDisabled(dialog, reply)
    // Escape and a click beside the dialog do not pretend either.
    await page.keyboard.press('Escape')
    await page.mouse.click(5, 5)
    await expect(dialog).toBeVisible()
    await answer.release()
    if (asksAgain) {
      await expect(dialog.locator('.error-box')).toHaveText('No answer (test)')
      await expect(dialog.getByRole('button', { name: confirm })).toBeEnabled()
      await keep(dialog).click()
    }
    await expect(dialog, reply).toHaveCount(0)
  }
  for (const [n, reply] of (['failed', 'refused', 'unknown'] as const).entries()) {
    await inFlight(await line.drag(), /^Change to/, 'orders.submit', reply)
    // each stays, and says so
    if (n) await openResults(page)
    await expect(results(page)).toHaveCount(n + 1)
    await page.keyboard.press('Escape')
    await expect(page.locator('.results-list')).toHaveCount(0)
  }
  await inFlight(await line.cancel(), 'Cancel order', 'orders.submit', 'failed', true)
  expect(await sent(page)).toEqual({ place: 1, replace: 0, cancel: 0 })
  await inFlight(await line.cancel(), 'Cancel order', 'orders.submit', 'sent')
  expect(await sent(page)).toEqual({ place: 1, replace: 0, cancel: 1 })
})

test('chart: a sent change holds its dialog until the reply', async () => {
  const page = await start()
  const line = await chartOrder(page)
  const dialog = await line.drag()
  const answer = await hold('orders.submit', 'sent')
  await dialog.getByRole('button', { name: /^Change to/ }).click()
  await answer.held()
  expect(await sent(page)).toEqual({ place: 1, replace: 1, cancel: 0 })
  await expectAllDisabled(dialog)
  await answer.release()
  await expect(dialog).toHaveCount(0)
  expect(await sent(page)).toEqual({ place: 1, replace: 1, cancel: 0 })
})

test('orders: "Send another cancel?" cannot be kept once sent, even when another row finishes meanwhile', async () => {
  const lost = { on: 'cancel', kind: 'fail-before' }
  const server = await startSimServer({ env: { TDSRV_SIM_FAULTS: JSON.stringify([lost, lost]), TDSRV_SIM_RECONCILE: '600000,600000' } })
  try {
    const page = await start({ server })
    const ids: Record<string, string> = {}
    for (const s of ['AAPL', 'MSFT']) {
      const r = await placeOrder(page, order(s, 1))
      expect(r.ok).toBe(true)
      ids[s] = r.intent.broker.orderId
    }
    await showTab(page, 'Orders')
    const orders = panel(page, 'orders')
    await orders.getByRole('button', { name: /^Working/ }).click()
    // the row names the order by its number
    const unknown = (s: string) => orders.locator('.inflight-row', { hasText: 'Outcome unknown' }).filter({ hasText: `#${ids[s]}` })
    for (const s of ['AAPL', 'MSFT']) {
      await orders.locator('tbody tr', { hasText: s }).getByRole('button', { name: 'Cancel', exact: true }).click()
      await (await confirmCancel(page)).click()
      await expect(unknown(s)).toBeVisible()
    }
    const again = unknown('AAPL').getByRole('button', { name: 'Cancel again…' })
    const dialog = page.getByRole('alertdialog', { name: 'Send another cancel?' })
    const send = dialog.getByRole('button', { name: 'Send another cancel' })

    for (const reply of ['failed', 'refused', 'unknown'] as const) {
      await again.click()
      const answer = await hold('orders.submit', reply)
      await send.click()
      await answer.held()
      await expectAllDisabled(dialog, reply)
      await answer.release()
      await expect(dialog, reply).toHaveCount(0)
    }
    expect((await sent(page)).cancel).toBe(2)

    // MSFT's Recheck starts before the dialog opens and ends while AAPL's cancel is on its way.
    const review = await hold('orders.cancelAgain', 'sent')
    await again.click()
    await review.held()
    const recheck = await hold('intents.recheck', 'sent')
    await unknown('MSFT').getByRole('button', { name: 'Recheck' }).click()
    await recheck.held()
    await review.release()
    await expect(dialog).toBeVisible()
    const answer = await hold('orders.submit', 'sent')
    await send.click()
    await answer.held()
    await recheck.release()
    await settled(page)
    await expectAllDisabled(dialog, 'after the other row finished')
    await answer.release()
    await expect(dialog).toHaveCount(0)
    expect((await sent(page)).cancel).toBe(3)
  } finally {
    await a.close()
    await server.stop()
  }
})

test('ticket, order change, Cancel all and agent approval: while the reply is held no button is ignored, and afterwards they work', async () => {
  const page = await start()
  // ticket
  const { ticket, send } = await reviewedTicket(page)
  let answer = await hold('orders.submit', 'failed')
  await send.click()
  await answer.held()
  await expectAllDisabled(ticket.locator('.ticket-actions'), 'ticket')
  await answer.release()
  await expect(ticket.getByRole('button', { name: 'Edit order' })).toBeEnabled()
  answer = await hold('orders.submit', 'sent')
  await send.click()
  await answer.held()
  await expectAllDisabled(ticket.locator('.ticket-actions'), 'ticket')
  await answer.release()
  await expect(ticket.getByRole('button', { name: /^New order/ })).toBeEnabled()
  expect(await sent(page)).toEqual({ place: 1, replace: 0, cancel: 0 })

  // changing a price in Orders
  await showTab(page, 'Orders')
  const orders = panel(page, 'orders')
  await orders.getByRole('button', { name: /^Working/ }).click()
  await orders.locator('tbody tr .clickable').first().click()
  await orders.locator('.inline-num').fill('1.05')
  await orders.locator('.inline-num').press('Enter')
  const change = orders.locator('.inline-confirm')
  await expect(change).toBeVisible()
  answer = await hold('orders.submit', 'failed')
  await change.getByRole('button', { name: /^Send change/ }).click()
  await answer.held()
  await expectAllDisabled(change, 'order change')
  await answer.release()
  await expect(change).toHaveCount(0)

  // Cancel all
  answer = await hold('orders.submit', 'failed')
  await orders.getByRole('button', { name: 'Cancel all' }).click()
  const all = page.getByRole('alertdialog', { name: 'Cancel this order?' })
  await all.getByRole('button', { name: 'Cancel order' }).click()
  await answer.held()
  await expectAllDisabled(all, 'Cancel all')
  await page.keyboard.press('Escape')
  await page.mouse.click(5, 5)
  await expect(all).toBeVisible()
  await answer.release()
  await expect(all.locator('.error-box')).toHaveText('No answer (test)')
  await all.getByRole('button', { name: 'Keep' }).click()
  await expect(all).toHaveCount(0)
  await expect(orders.getByRole('button', { name: 'Cancel all' })).toBeEnabled()

  // agent approval
  const ask = await agent(page)
  const { answer: agentAnswer } = await ask('NVDA')
  const modal = page.locator('.approval')
  answer = await hold('approvals.respond', 'failed')
  await modal.getByRole('button', { name: 'Approve' }).click()
  await answer.held()
  await expectAllDisabled(modal, 'approval')
  await page.keyboard.press('Escape')
  await expect(modal).toBeVisible()
  await answer.release()
  await expect(modal.locator('.error-box')).toContainText('No answer (test)')
  await modal.getByRole('button', { name: 'Reject' }).click()
  await expect(modal).toHaveCount(0)
  expect(await agentAnswer).toMatch(/reject/i)
  expect(await sent(page)).toEqual({ place: 1, replace: 0, cancel: 0 })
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

test('Settings: the desk behind takes no keys, Escape closes, focus returns', async () => {
  const page = await start()
  const { send } = await reviewedTicket(page)
  const dialog = '.settings'
  for (const [opener, section] of [
    ['.statusbar .env', 'Connection'],
    ['.statusbar .agents-btn', 'Agents'],
    ['.statusbar .settings-btn', 'Look']
  ]) {
    await page.locator(opener).click()
    await expect(page.locator(dialog).getByRole('tab', { selected: true })).toContainText(section)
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

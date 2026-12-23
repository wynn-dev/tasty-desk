import { expect, test } from '@playwright/test'
import { startSimServer, type SimServer } from '../scripts/sim-server.mjs'
import { expectConnected, launch, pairPhone, panel, pickSymbol, showTab, type Launched, type TestHooks } from './app'

// A close stays a close all the way out, and a result stays with the order it
// is about. Against a simulator server, with a scripted Touch ID.

let a: Launched
let server: SimServer | undefined
test.afterEach(async () => {
  await a?.close()
  await server?.stop()
  server = undefined
})

const hooks = <T>(fn: (t: TestHooks) => T) => a.app.evaluate((_e, src) => new Function('t', `return (${src})(t)`)((globalThis as any).__tastyTest), fn.toString()) as Promise<T>
const answer = async (ok: boolean) => {
  await expect.poll(() => hooks((t) => !!t.settle)).toBe(true)
  await hooks(ok ? (t) => t.settle!(true) : (t) => t.settle!(false))
}
const prompts = (auth: 'allow' | 'wait') => hooks(auth === 'wait' ? (t) => void (t.auth = 'wait') : (t) => void (t.auth = 'allow'))
const es = (action: 'Buy' | 'Sell') => ({ orderType: 'Market' as const, timeInForce: 'Day' as const, legs: [{ instrumentType: 'Future' as const, symbol: '/ES', quantity: 1, action }] })

for (const quick of [false, true])
  test(`Close on one long /ES, and another device sells it while Touch ID is open: approving opens no short (${quick ? 'quick send' : 'Review and Send'})`, async () => {
    a = await launch()
    const { page } = a
    await expectConnected(page)
    await page.evaluate((q) => window.tasty.updateSettings({ confirmOrders: !q }), quick)
    const phone = await pairPhone(a.server, 'all')
    const accountNumber = '5WT00001'
    const held = async () => (await phone.call('account.snapshot', { accountNumber })).positions.filter((p) => p.symbol.startsWith('/ES')).map((p) => p.quantity)
    const trade = async (action: 'Buy' | 'Sell') => {
      const i = await phone.preview({ accountNumber, order: es(action) })
      expect((await phone.submitIntent({ accountNumber, intentId: i.id })).outcome).toBe('accepted')
    }
    // the simulator's account starts with one
    await expect.poll(held).toEqual([1])

    await showTab(page, 'Positions')
    const row = panel(page, 'positions').locator('tbody tr', { hasText: /^\/ES/ })
    await row.getByRole('button', { name: 'Close' }).click()
    const ticket = panel(page, 'ticket')
    await ticket.getByRole('combobox', { name: 'Order type' }).selectOption('Market')
    await prompts('wait')
    if (!quick) {
      await ticket.getByRole('button', { name: 'Review' }).click()
      await expect(ticket.locator('.review-frozen')).toContainText(/Closes long 1 \/ES/)
    }
    await ticket.getByRole('button', { name: /^Send/ }).click()
    await expect.poll(() => hooks((t) => !!t.settle)).toBe(true)
    await trade('Sell')
    await expect.poll(held).toEqual([])
    await expect(row).toHaveCount(0)
    await answer(true)

    await expect(ticket.locator('.error-box')).toContainText(/Not sent: .*You now hold 0 \/ES\w+, so this would open a short/)
    expect(await held()).toEqual([])
    // the other device's, and none of this one
    expect((await phone.call('account.snapshot', { accountNumber })).orders.filter((o) => o.legs[0]!.symbol.startsWith('/ES'))).toHaveLength(1)
    await phone.close()
  })

const late: ['accepted' | 'failed' | 'unknown', RegExp][] = [
  ['accepted', /Sent #\d+/],
  ['failed', /Touch ID|Cancelled/],
  ['unknown', /Outcome unknown/]
]
for (const quick of [false, true])
  for (const [what, says] of late)
    test(`a result that comes when the ticket shows another order in another account names its own: ${what} (${quick ? 'quick send' : 'Review and Send'})`, async () => {
      server = await startSimServer({ env: what === 'unknown' ? { TDSRV_SIM_FAULTS: JSON.stringify([{ on: 'submit', kind: 'fail-before' }]), TDSRV_SIM_RECONCILE: '600000,600000' } : {} })
      a = await launch({ server })
      const { page } = a
      await expectConnected(page)
      await page.evaluate((q) => window.tasty.updateSettings({ confirmOrders: !q }), quick)
      const ticket = panel(page, 'ticket')
      await pickSymbol(ticket, 'MSFT')
      await expect(ticket.locator('.legs')).toContainText('MSFT')
      await ticket.locator('.price-row input').fill('1')
      await prompts('wait')
      if (!quick) await ticket.getByRole('button', { name: 'Review' }).click()
      await ticket.getByRole('button', { name: /^Send/ }).click()
      await expect.poll(() => hooks((t) => !!t.settle)).toBe(true)

      await page.locator('.acct-select').selectOption('5WT00002')
      await pickSymbol(ticket, 'AMD')
      await expect(ticket.locator('.legs')).toContainText('AMD')
      await ticket.locator('.price-row input').fill('2')
      await expect(ticket).toContainText('5WT00002')
      await answer(what !== 'failed')

      const box = page.locator(what === 'accepted' ? '.order-done' : '.order-results .alarm')
      await expect(box).toContainText(says)
      await expect(box).toContainText('BUY 1 MSFT · LMT 1.00')
      await expect(box).toContainText('5WT00001')
      await page.screenshot({ path: test.info().outputPath('late.png') })
      // and the order on the ticket is nobody's result
      const draft = ticket.locator('.ticket-body')
      await expect(draft.locator('.ok-box, .error-box, .warn-box, .review.bad')).toHaveCount(0)
      await expect(draft.getByRole('button', { name: quick ? /^Send/ : 'Review' })).toBeEnabled()
      await expect(draft.getByRole('button', { name: quick ? /^Send/ : 'Review' })).toContainText('AMD')
      if (what !== 'accepted') await box.getByRole('button', { name: 'Dismiss' }).click()
      if (what === 'unknown') await page.getByRole('button', { name: 'I checked, dismiss' }).click()
      await expect(box).toHaveCount(0)
      const outcomes = await page.evaluate(async () => (await window.tasty.intents()).filter((i) => i.dispatch !== undefined).map((i) => [i.outcome, i.accountNumber]))
      expect(outcomes).toEqual(what === 'failed' ? [] : [[what, '5WT00001']])
    })

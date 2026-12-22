import { expect, test } from '@playwright/test'
import { expectConnected, launch, panel, pickSymbol, type Launched } from './app'

// Pairing through the Server dialog, live permission changes and revocation,
// all driven from the server CLI the way an owner would.

let a: Launched
test.afterEach(async () => {
  await a?.close()
})

test('background pairing closes only the automatic Server prompt', async () => {
  a = await launch({ permissions: false })
  const { page, app, server } = a
  const prompt = page.locator('.modal.server-dialog')
  await expect(prompt).toBeVisible()

  const next = app.waitForEvent('window')
  await page.evaluate(() => window.tasty.newWindow())
  const other = await next
  const settings = other.locator('.modal.server-dialog')
  await settings.getByRole('button', { name: 'Cancel' }).click()
  await other.locator('.statusbar .env').click()
  await expect(settings).toBeVisible()

  // Complete pairing outside either dialog, just as startup provisioning does.
  await page.evaluate((link) => window.tasty.pairServer({ link }), server.pair().link)
  await expectConnected(page)
  await expect(prompt).toBeHidden()
  await expect(settings.locator('.server-perms')).toContainText('read')
})

test('pairs with a link, trades only after a grant, and drops at once when revoked', async () => {
  a = await launch({ permissions: false })
  const { page, server } = a
  // Unpaired: the dialog opens by itself and nothing streams.
  const modal = page.locator('.modal.server-dialog')
  await expect(modal).toBeVisible()
  await expect(page.locator('.statusbar .env')).toHaveText('NOT PAIRED')

  // A wrong code is refused and nothing is saved.
  await modal.locator('input[name="pair-input"]').fill('AAAAA-AAAAA')
  await modal.locator('input[name="server-url"]').fill(server.url)
  await modal.getByRole('button', { name: 'Pair', exact: true }).click()
  await expect(modal.locator('.error-box')).toContainText(/Wrong or expired/)

  // The link from `tdsrv pair` with the default permissions.
  const pairing = server.pair('read,preview')
  await modal.locator('input[name="pair-input"]').fill(pairing.link)
  await modal.locator('input[name="device-name"]').fill('e2e desk')
  await modal.getByRole('button', { name: 'Pair', exact: true }).click()
  await expect(modal.locator('.ok-box')).toContainText('Paired')
  await expect(modal.locator('.server-perms')).toHaveText('read, preview')
  await expect(modal).toContainText('tdsrv devices grant')
  await modal.getByRole('button', { name: 'Close' }).click()
  await expectConnected(page)
  await expect(page.locator('.statusbar .env')).toHaveText('SIMULATOR')

  const devices = JSON.parse(server.cli(['devices', 'list', '--json'])) as { id: string; name: string }[]
  expect(devices).toHaveLength(1)
  expect(devices[0].name).toBe('e2e desk')
  const id = devices[0].id

  // Review works; sending is refused by the server.
  const ticket = panel(page, 'ticket')
  await pickSymbol(ticket, 'AAPL')
  await ticket.locator('.price-row input').fill('1')
  await ticket.getByRole('button', { name: 'Review' }).click()
  await expect(ticket.locator('.review.ok')).toBeVisible()
  const denied = await page.evaluate(async () => {
    const t = (window as any).tasty
    const i = await t.preview({
      accountNumber: '5WT00001',
      order: { orderType: 'Limit', timeInForce: 'Day', price: 1, priceEffect: 'Debit', legs: [{ instrumentType: 'Equity', symbol: 'AAPL', quantity: 1, action: 'Buy to Open' }] }
    })
    return t.submitIntent({ intentId: i.id, accountNumber: i.accountNumber }).then(
      () => 'sent',
      (e: Error) => e.message
    )
  })
  expect(denied).toMatch(/"trade" permission/)

  // Grant on the server: applies to the live connection.
  server.cli(['devices', 'grant', id, 'trade', 'modify'])
  await page.locator('.statusbar .env').click()
  await expect(modal.locator('.server-perms')).toHaveText('read, preview, trade, modify')
  await modal.getByRole('button', { name: 'Close' }).click()
  // The review from before the grant is still on screen: send it.
  await ticket.getByRole('button', { name: /^Send/ }).click()
  await expect(ticket.locator('.ok-box')).toContainText('Sent')

  // Revoke on the server: the app drops within a second and says why.
  server.cli(['devices', 'revoke', id, '--yes'])
  await expect(page.locator('.statusbar .env')).toHaveText('OFFLINE', { timeout: 5000 })
  await page.locator('.statusbar .env').click()
  await expect(modal.locator('.error-box')).toContainText(/revoked/)
})

import { expect, test } from '@playwright/test'
import { startSimServer } from '../scripts/sim-server.mjs'
import { expectConnected, launch, panel, pickSymbol, showTab, type Launched } from './app'

// Regression tests for the order-safety re-review (desktop side), against a
// simulator server. TDSRV_SIM_FAULTS injects broker faults (simulator only).

let a: Launched
test.afterEach(async () => {
  await a?.close()
})

const order = (price = 1, symbol = 'AAPL') => ({ orderType: 'Limit', timeInForce: 'Day', price, priceEffect: 'Debit', legs: [{ instrumentType: 'Equity', symbol, quantity: 1, action: 'Buy to Open' }] })

test('H10: an unknown outcome behind 101 newer reviews still shows after a restart, and acknowledging it is per device', async () => {
  // reconciliation slowed down (as for an old unknown), so only the desk's own startup query can bring it back
  const server = await startSimServer({ env: { TDSRV_SIM_FAULTS: JSON.stringify([{ on: 'submit', kind: 'fail-before' }]), TDSRV_SIM_RECONCILE: '600000,600000' } })
  a = await launch({ server })
  await expectConnected(a.page)
  const unknownId = await a.page.evaluate(async (o) => {
    const t = (window as any).tasty
    const i = await t.preview({ accountNumber: '5WT00001', order: o, clientRequestId: crypto.randomUUID() })
    const r = await t.submitIntent({ intentId: i.id, accountNumber: '5WT00001' })
    for (let n = 0; n < 101; n++) await t.preview({ accountNumber: '5WT00001', order: o, clientRequestId: crypto.randomUUID() })
    return r.outcome === 'unknown' ? r.id : `not unknown: ${r.outcome}`
  }, order(1))
  expect(unknownId).not.toMatch(/^not unknown/)
  const { home } = a
  await a.close({ keepHome: true, keepServer: true })
  a = await launch({ server, home })
  await expectConnected(a.page)
  await showTab(a.page, 'Orders')
  const row = panel(a.page, 'orders').locator(`[data-intent="${unknownId}"]`)
  await expect(row).toContainText('Outcome unknown')
  // acknowledge on this device: hidden here, still unresolved on the server
  await row.getByRole('button', { name: 'Acknowledge' }).click()
  await expect(row).toHaveCount(0)
  const still = await a.page.evaluate(async (id) => {
    const list = await (window as any).tasty.intents()
    return list.find((i: any) => i.id === id)?.outcome
  }, unknownId)
  expect(still).toBe('unknown')
  await a.close()
  await server.stop()
})

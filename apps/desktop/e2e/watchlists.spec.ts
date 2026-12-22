import { expect, test, type Page } from '@playwright/test'
import type { TastyDeskClient } from '@tasty-desk/protocol'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startSimServer, type SimServer } from '../scripts/sim-server.mjs'
import { expectConnected, launch, pairPhone, panel, pickSymbol, type Launched } from './app'

// The watchlists are the server's: every paired device shows and edits the same ones.

let a: Launched | undefined
let server: SimServer | undefined
let phone: TastyDeskClient | undefined
test.afterEach(async () => {
  await a?.close()
  phone?.close()
  await server?.stop()
  a = server = phone = undefined
})

const items = (...syms: string[]) => syms.map((s) => ({ symbol: s, instrumentType: 'Equity' as const, streamerSymbol: s }))
const list = (name: string, ...syms: string[]) => ({ name, items: items(...syms) })
type Lists = { name: string; items: { symbol: string }[] }[]
const brief = (lists: Lists) => lists.map((l) => `${l.name}: ${l.items.map((i) => i.symbol).join(' ')}`)

const wl = (page: Page) => panel(page, 'watchlist')
const names = (page: Page) => wl(page).getByLabel('Watchlist', { exact: true }).locator('option').allTextContents()
/** The symbols drawn in the panel, top to bottom. */
const shown = (page: Page) =>
  wl(page).evaluate((el) => {
    const grid = (el.querySelector('canvas.grid-canvas') as any)?.__grid
    return grid ? Array.from({ length: grid.rowCount() }, (_, i) => grid.getRow(i).symbol) : []
  })
const onServer = async () => brief((await phone!.call('watchlists.get')).lists)
/** Change the lists on the second device. */
const fromPhone = async (change: (lists: any[]) => any[]) => {
  const { lists, rev } = await phone!.call('watchlists.get')
  await phone!.call('watchlists.set', { lists: change(lists), baseRev: rev })
}

test('an edit on one device shows on the other, in every window', async ({}, info) => {
  a = await launch()
  phone = await pairPhone(a.server)
  const { page } = a
  await expectConnected(page)
  const heard: string[][] = []
  phone.on('watchlists', (w) => heard.push(brief(w.lists)))
  const first = ['SPY', 'QQQ', 'IWM', 'AAPL', 'MSFT', 'NVDA', 'TSLA', 'AMZN', 'META', 'GOOGL']
  await expect.poll(onServer).toEqual([`Main: ${first.join(' ')}`])

  // Desktop to phone
  await pickSymbol(wl(page), 'GLD')
  await expect.poll(() => heard.at(-1)).toEqual([`Main: ${first.join(' ')} GLD`])

  // Phone to desktop: added, removed and reordered in one go, and a new list.
  await fromPhone(([main]) => [{ ...main, items: items('TLT', 'QQQ', 'SPY', 'AMD', 'NVDA') }, list('From the phone', 'SLV', 'USO')])
  await expect.poll(() => shown(page)).toEqual(['TLT', 'QQQ', 'SPY', 'AMD', 'NVDA'])
  expect(await names(page)).toEqual(['Main', 'From the phone', 'New list…'])
  await expect.poll(() => wl(page).locator('canvas.grid-canvas').evaluate((el: any) => el.__grid.getRow('AMD').last)).toMatch(/\d+\.\d{2}/)
  await page.screenshot({ path: info.outputPath('from-the-phone.png') })

  // A second window has the same lists.
  const opened = a.app.waitForEvent('window')
  await page.evaluate(() => window.tasty.popout({ component: 'watchlist', params: { link: 'none', list: 'From the phone' } }, 200, 200))
  const two = await opened
  await expect.poll(() => shown(two)).toEqual(['SLV', 'USO'])
  await fromPhone((lists) => lists.map((l) => (l.name === 'From the phone' ? list(l.name, 'SLV', 'UNG') : l)))
  await expect.poll(() => shown(two)).toEqual(['SLV', 'UNG'])

  // Renamed elsewhere, the panel follows; deleted elsewhere, it says so and shows the first list.
  const pick = wl(two).locator('select[aria-label="Watchlist"]')
  await fromPhone((lists) => lists.map((l) => (l.name === 'From the phone' ? { ...l, name: 'Commodities' } : l)))
  await expect(pick).toHaveValue('Commodities')
  await expect(two.locator('.dv-tab')).toHaveText('Watchlist · Commodities')
  await expect.poll(() => shown(two)).toEqual(['SLV', 'UNG'])
  await fromPhone((lists) => lists.filter((l) => l.name !== 'Commodities'))
  await expect(wl(two).getByRole('status')).toHaveText('“Commodities” was deleted.')
  await expect(pick).toHaveValue('Main')
})

test('the lists an older desktop kept join the server’s once', async () => {
  server = await startSimServer()
  phone = await pairPhone(server)
  await phone.call('watchlists.set', { lists: [list('Main', 'TLT', 'SPY')], baseRev: 0 })
  const home = mkdtempSync(join(tmpdir(), 'tasty-desk-e2e-'))
  const state = join(home, 'state.json')
  writeFileSync(state, JSON.stringify({ settings: { watchlists: [list('Main', 'SPY', 'QQQ'), list('Mine', 'NVDA')] } }))
  a = await launch({ server, home, env: { TASTY_DESK_PAIR: server.pair('all').link } })
  await expectConnected(a.page)
  await expect.poll(onServer).toEqual(['Main: TLT SPY QQQ', 'Mine: NVDA'])
  await expect.poll(() => shown(a!.page)).toEqual(['TLT', 'SPY', 'QQQ'])
  await expect.poll(() => readFileSync(state, 'utf8')).not.toContain('NVDA')

  // What is removed afterwards stays removed, also after a restart.
  await fromPhone(() => [list('Main', 'TLT')])
  await expect.poll(() => shown(a!.page)).toEqual(['TLT'])
  await a.close({ keepHome: true })
  a = await launch({ server, home })
  await expectConnected(a.page)
  await expect.poll(() => shown(a!.page)).toEqual(['TLT'])
  expect(await onServer()).toEqual(['Main: TLT'])
})

test('an old Main that does not fit with the server’s can be trimmed until it does', async () => {
  server = await startSimServer()
  phone = await pairPhone(server)
  await phone.call('watchlists.set', { lists: [list('Main', ...Array.from({ length: 495 }, (_, i) => `S${i}`))], baseRev: 0 })
  const home = mkdtempSync(join(tmpdir(), 'tasty-desk-e2e-'))
  const old = ['SPY', 'QQQ', 'IWM', 'AAPL', 'MSFT', 'NVDA', 'TSLA', 'AMZN', 'META', 'GOOGL']
  writeFileSync(join(home, 'state.json'), JSON.stringify({ settings: { watchlists: [list('Main', ...old)] } }))
  a = await launch({ server, home, env: { TASTY_DESK_PAIR: server.pair('all').link } })
  const { page } = a
  await expectConnected(page)
  await expect(wl(page).getByRole('status')).toContainText('at most 500 symbols')
  const count = async () => (await shown(page)).length
  await expect.poll(count).toBe(505)
  const remove = (symbol: string) => page.evaluate((s) => window.tasty.editWatchlists({ op: 'remove', list: 'Main', symbol: s }), symbol)
  await remove('SPY')
  await remove('QQQ')
  await expect.poll(count).toBe(503)
  for (const s of ['S0', 'S1', 'S2']) await remove(s)
  await expect.poll(count).toBe(500)
  await expect(wl(page).getByRole('status')).toHaveCount(0)
  expect((await phone.call('watchlists.get')).lists[0]!.items.map((i) => i.symbol)).toEqual(await shown(page))
})

test('an old Main too long for an empty server can be trimmed after a restart', async () => {
  server = await startSimServer()
  phone = await pairPhone(server)
  const home = mkdtempSync(join(tmpdir(), 'tasty-desk-e2e-'))
  const old = Array.from({ length: 505 }, (_, i) => `S${i}`)
  writeFileSync(join(home, 'state.json'), JSON.stringify({ settings: { watchlists: [list('Main', ...old)] } }))
  a = await launch({ server, home, env: { TASTY_DESK_PAIR: server.pair('all').link } })
  await expectConnected(a.page)
  await expect(wl(a.page).getByRole('status')).toContainText('at most 500 symbols')
  await a.close({ keepHome: true })
  a = await launch({ server, home })
  const { page } = a
  await expectConnected(page)
  await expect(wl(page).getByRole('status')).toContainText('at most 500 symbols')
  const remove = (symbol: string) => page.evaluate((s) => window.tasty.editWatchlists({ op: 'remove', list: 'Main', symbol: s }), symbol)
  for (const s of ['S0', 'S1']) await remove(s)
  await expect.poll(async () => (await shown(page)).length).toBe(503)
  for (const s of ['S2', 'S3', 'S4']) await remove(s)
  await expect.poll(onServer).toEqual([`Main: ${old.slice(5).join(' ')}`])
})

test('an import stays apart from an old list of the same name while Main does not fit', async () => {
  server = await startSimServer()
  phone = await pairPhone(server)
  await phone.call('watchlists.set', { lists: [list('Main', ...Array.from({ length: 495 }, (_, i) => `S${i}`))], baseRev: 0 })
  const home = mkdtempSync(join(tmpdir(), 'tasty-desk-e2e-'))
  const old = ['SPY', 'QQQ', 'IWM', 'AAPL', 'MSFT', 'NVDA', 'TSLA', 'AMZN', 'META', 'GOOGL']
  writeFileSync(join(home, 'state.json'), JSON.stringify({ settings: { watchlists: [list('Main', ...old), list('Tech', 'TLT')] } }))
  a = await launch({ server, home, env: { TASTY_DESK_PAIR: server.pair('all').link } })
  const { page } = a
  await expectConnected(page)
  await expect(wl(page).getByRole('status')).toContainText('at most 500 symbols')
  await wl(page).getByRole('button', { name: 'Import' }).click()
  await expect(wl(page).locator('.panel-note')).toHaveText('Imported 2 lists.')
  expect((await names(page)).sort()).toEqual(['Futures', 'Main', 'New list…', 'Tech', 'Tech (tt)'])
  for (const s of old.slice(0, 5)) await page.evaluate((s) => window.tasty.editWatchlists({ op: 'remove', list: 'Main', symbol: s }), s)
  await expect.poll(onServer).toContain('Tech: TLT')
})

test('pairing with another server leaves the lists of the first one behind', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  await page.evaluate(async () => {
    await window.tasty.editWatchlists({ op: 'create', list: 'Only on A' })
    await window.tasty.editWatchlists({ op: 'delete', list: 'Main' })
  })
  await expect.poll(() => names(page)).toEqual(['Only on A', 'New list…'])

  server = await startSimServer()
  phone = await pairPhone(server)
  await page.locator('.statusbar .env').click()
  const modal = page.locator('.server-dialog')
  await modal.getByRole('button', { name: /Pair again/ }).click()
  await modal.locator('input[name="pair-input"]').fill(server.pair('all').link)
  await modal.getByRole('button', { name: 'Pair', exact: true }).click()
  await expect(page.locator('.statusbar .env')).toHaveAttribute('title', `Server: ${server.url}`)
  await expect.poll(async () => (await phone!.call('watchlists.get')).lists.map((l) => l.name)).toEqual(['Main'])
  await expect.poll(() => names(page)).toEqual(['Main', 'New list…'])
})

test('without the server the last lists are shown, and say they cannot be changed', async () => {
  a = await launch()
  phone = await pairPhone(a.server)
  await expectConnected(a.page)
  await expect.poll(onServer).toHaveLength(1)
  await fromPhone(() => [list('Main', 'TLT', 'SPY')])
  await expect.poll(() => shown(a!.page)).toEqual(['TLT', 'SPY'])
  phone.close()
  const { home } = a
  server = a.server
  await a.close({ keepHome: true, keepServer: true })
  await server.stop()

  a = await launch({ server, home })
  const { page } = a
  await expect.poll(() => shown(page)).toEqual(['TLT', 'SPY'])
  const imp = wl(page).getByRole('button', { name: 'Import' })
  await expect(imp).toBeDisabled()
  await expect(imp).toHaveAttribute('title', /Offline/)
  const refused = await page.evaluate(() => window.tasty.editWatchlists({ op: 'remove', list: 'Main', symbol: 'SPY' }).then(() => 'saved', (e) => String(e)))
  expect(refused).toMatch(/Offline: lists can be changed once the server is connected/)
  expect(await shown(page)).toEqual(['TLT', 'SPY'])
})

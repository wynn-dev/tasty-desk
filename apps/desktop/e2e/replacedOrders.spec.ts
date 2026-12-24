import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { expect, test, type Page } from '@playwright/test'
import { expectConnected, launch, panel, pickSymbol, results, showTab, type Launched } from './app'

// tastytrade changes an order by ending it and putting another in its place, and
// that the old one ended can be reported late: after the new one worked, filled or
// was cancelled. The old order never shows as working again, in any window.

let a: Launched

/** What a test does with the broker of scripts/late-reports.mjs, and with the app: `reopen` starts it again on the same profile. */
interface Late {
  /** one or more things that happen, in this order; answers with every order as the broker has it then */
  happens(...what: string[]): Promise<string[]>
  reopen(): Promise<void>
}
async function withLateReports(run: (t: Late) => Promise<void>) {
  const child = spawn('bun', ['scripts/late-reports.mjs'], { stdio: ['pipe', 'pipe', 'inherit'] })
  const exited = once(child, 'exit')
  try {
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
    const read = async () => JSON.parse(String((await lines.next()).value))
    const [link, again] = await read()
    const server = { pair: () => ({ link, again }) } as any
    a = await launch({ server })
    const { home } = a
    await expectConnected(a.page)
    await run({
      async happens(...what) {
        let book: string[] = []
        for (const x of what) {
          child.stdin.write(`${x}\n`)
          book = await read()
        }
        return book
      },
      async reopen() {
        const windows = a.app.windows().length
        await a.close({ keepHome: true, keepServer: true })
        a = await launch({ server, home })
        await expectConnected(a.page)
        await expect.poll(() => a.app.windows().length).toBe(windows)
      }
    })
  } finally {
    await a?.close()
    child.stdin.end()
    await exited
  }
}

/** This window, and one with Orders alone. It comes back with the app, so it is opened only once. */
async function twoWindows() {
  if (a.app.windows().length < 2) await Promise.all([a.app.waitForEvent('window'), a.page.evaluate(() => window.tasty.popout({ component: 'orders', params: { link: 'none' } }, 200, 200))])
  const both = a.app.windows()
  expect(both).toHaveLength(2)
  for (const page of both) await expectConnected(page)
  return both
}
/** The rows of Orders in this window, under Working or All. */
async function ordersOf(page: Page, filter: 'Working' | 'All') {
  await showTab(page, 'Orders')
  const orders = panel(page, 'orders')
  await orders.locator('.toolbar').getByRole('button', { name: new RegExp(`^${filter}`) }).click()
  return orders.locator('tbody tr')
}
/** Exactly these orders work, in every window: listed, counted, and each with a Cancel button. */
async function working(pages: Page[], ...orders: (string | RegExp)[]) {
  for (const page of pages) {
    const rows = await ordersOf(page, 'Working')
    const box = panel(page, 'orders')
    await expect(box.getByRole('button', { name: `Working (${orders.length})` })).toBeVisible()
    await expect(rows).toHaveCount(orders.length)
    for (const o of orders) await expect(rows.filter({ hasText: o }).getByRole('button', { name: 'Cancel', exact: true })).toHaveCount(1)
    await expect(box.getByRole('button', { name: 'Cancel all' })).toBeEnabled({ enabled: orders.length > 0 })
  }
}
const says = () => panel(a.page, 'ticket').locator('.ok-box,.warn-box')

/** 10 MSFT for 400, or a bracket of them with a take profit at 900 and a stop at 300. */
async function sent(bracket = false) {
  const ticket = panel(a.page, 'ticket')
  await pickSymbol(ticket, 'MSFT')
  await ticket.locator('label', { hasText: 'Quantity' }).locator('input').fill('10')
  await ticket.locator('.price-row input').fill('400')
  if (bracket) {
    await ticket.getByRole('checkbox', { name: /Attach take-profit/ }).check()
    await ticket.locator('label', { hasText: 'Take profit' }).locator('input').fill('900')
    await ticket.locator('label', { hasText: 'Stop loss' }).locator('input').fill('300')
  }
  await ticket.getByRole('button', { name: 'Review' }).click()
  await ticket.getByRole('button', { name: /^Send/ }).click()
  await expect(says()).toContainText('Sent #1000000 · Live')
}
const LOST = 'No stop loss working'
/** Where a test keeps its picture for the pull request, when asked to. */
const picture = async (name: string) => {
  if (process.env.TD_SHOTS) await a.page.screenshot({ path: join(process.env.TD_SHOTS, `${name}.png`) })
}

test('an order that was changed and then filled whole stays filled in the ticket and out of Working', () =>
  withLateReports(async ({ happens }) => {
    await sent()
    const both = await twoWindows()
    await happens('hold', 'change Limit Limit 550')
    await expect(says()).toHaveText('Changed to 550.00 · Live · order #1000001, was #1000000 (end not reported yet)')
    await working(both, '550.00 db')
    expect(await happens('fill')).toEqual(['1000000 Limit Cancelled', '1000001 Limit Filled'])
    await expect(says()).toHaveText('Changed to 550.00 · Filled · order #1000001, was #1000000 (end not reported yet)')
    await working(both)
    await picture('filled')
    for (const page of both) {
      const old = (await ordersOf(page, 'All')).filter({ hasText: '400.00 db' })
      await expect(old).toContainText('Replaced by #1000001 · its end and any last fills not reported yet')
      await expect(old.getByRole('button')).toHaveCount(0)
    }
    await picture('filled-all')
    await happens('release')
    await expect(says()).toHaveText('Changed to 550.00 · Filled · order #1000001, was #1000000')
    for (const page of both) await expect((await ordersOf(page, 'All')).filter({ hasText: '400.00 db' })).toContainText('Cancelled')
    await working(both)
  }))

for (const [what, changes, stop, left, reads] of [
  ['was changed and then cancelled elsewhere', [['change Stop Stop 295', '295.00 · Live'], ['end Stop', '295.00 · Cancelled']], '295.00 · Cancelled', ['900.00'], 'Ended: #1000003 Cancelled. '],
  ['became a limit', [['change Stop Limit 850', 'LMT 850.00 · Live']], 'LMT 850.00 · Live', ['900.00', '850.00'], '']
] as const)
  test(`a bracket whose stop ${what} says that no stop works, also after a restart`, () =>
    withLateReports(async ({ happens, reopen }) => {
      await sent(true)
      await happens('fill Limit')
      await expect(says()).toContainText('Filled')
      let both = await twoWindows()
      await working(both, '900.00', '300.00')
      await happens('hold')
      for (const [change, seen] of changes) {
        await happens(change)
        await expect(says()).toContainText(`Stop loss: Changed to ${seen}`)
      }
      await expect(says()).toContainText(`Stop loss: Changed to ${stop} · order #1000003, was #1000002 (end not reported yet)`)
      const warns = async (words: string) => {
        for (const page of both) {
          await expect(results(page)).toHaveCount(1)
          await expect(results(page)).toContainText(LOST)
          await expect(page.locator('.results-bar .words')).toHaveAttribute('title', new RegExp(`${words.replace(/[.?]/g, '\\$&')}$`))
        }
      }
      const late = `${reads}#1000002 was replaced by #1000003; its end is not reported yet.`
      await warns(late)
      await working(both, ...left)
      await picture(left.length > 1 ? 'limit' : 'stop')
      await reopen()
      both = await twoWindows()
      await warns(late)
      await working(both, ...left)
      // dismissed in one window: the late report is no new loss
      await results(both[1]!).getByRole('button', { name: 'Dismiss' }).click()
      for (const page of both) await expect(results(page)).toHaveCount(0)
      await happens('release')
      await expect((await ordersOf(both[0]!, 'All')).filter({ hasText: '300.00' })).toContainText('Cancelled')
      await working(both, ...left)
      for (const page of both) await expect(results(page)).toHaveCount(0)
    }))

// the apps hear of an account every 50 ms at most, so of the new order only that it ended
test('a change that is made and cancelled between two reports to the app leaves nothing working', () =>
  withLateReports(async ({ happens }) => {
    await sent()
    const both = await twoWindows()
    expect(await happens('hold', 'change Limit Limit 550', 'end')).toEqual(['1000000 Limit Cancelled', '1000001 Limit Cancelled'])
    await expect(says()).toHaveText('Changed to 550.00 · Cancelled · order #1000001, was #1000000 (end not reported yet)')
    await working(both)
  }))

test('an old order is not said to be live when its change ended and nobody saw that one work', () =>
  withLateReports(async ({ happens }) => {
    await sent()
    const both = await twoWindows()
    await happens('hold', 'miss', 'change Limit Limit 550', 'end')
    await expect(says()).toHaveText('Sent #1000000 · Not known whether it still works · change #1000001 Cancelled')
    await expect(says()).toHaveClass(/warn-box/)
    await working(both, 'Not known whether it still works: it was changed to #1000001, which ended')
    await picture('unknown')
    await happens('release')
    await expect(says()).toHaveText('Changed to 550.00 · Cancelled · order #1000001, was #1000000')
    await working(both)
  }))

test('a change with no status keeps the original and its Cancel button in Working and All', () =>
  withLateReports(async ({ happens }) => {
    await sent()
    await happens('refuse Limit incomplete')
    await expect(says()).toContainText('Not known whether it still works')
    for (const filter of ['Working', 'All'] as const) {
      const rows = await ordersOf(a.page, filter)
      await expect(rows.filter({ hasText: 'Status unknown' })).toBeVisible()
      const original = rows.filter({ hasText: 'Not known whether it still works' })
      await expect(original).not.toContainText('which ended')
      await expect(original.getByRole('button', { name: 'Cancel', exact: true })).toBeEnabled()
      await picture(`missing-status-${filter}`)
    }
  }))

test('a price being changed in All is closed when its order is replaced elsewhere', () =>
  withLateReports(async ({ happens }) => {
    await sent()
    const rows = await ordersOf(a.page, 'All')
    const box = panel(a.page, 'orders')
    const edit = async (shown: string, price: string) => {
      await rows.getByText(shown).click()
      await box.getByLabel('New limit price').fill(price)
    }
    await edit('400.00 db', '410')
    await happens('hold', 'change Limit Limit 550')
    await expect(rows.filter({ hasText: 'Replaced by #1000001' })).toBeVisible()
    await expect(box.getByLabel('New limit price')).toHaveCount(0)
    await expect(box.getByRole('button', { name: 'Review' })).toHaveCount(0)
    // the same with a review on screen, which says why it is gone
    await edit('550.00 db', '555')
    await box.getByRole('button', { name: 'Review' }).click()
    await expect(box.getByRole('button', { name: /^Send change/ })).toBeVisible()
    await happens('hold', 'change Limit Limit 560')
    await expect(rows.filter({ hasText: 'Replaced by #1000002' })).toContainText('The order changed while its change was being reviewed')
    await expect(box.getByRole('button', { name: /^Send change|^Review$/ })).toHaveCount(0)
  }))

test('a change that was rejected or has no answer leaves the old order working', () =>
  withLateReports(async ({ happens }) => {
    await sent(true)
    await happens('fill Limit')
    const both = await twoWindows()
    await happens('refuse Stop')
    await expect(says()).toContainText('Stop loss: Sent #1000002 · Live · change #1000003 Rejected')
    await working(both, '900.00', '300.00')
    await happens('lose')
    const orders = panel(both[0]!, 'orders')
    await orders.getByText('300.00').click()
    await orders.getByLabel('New stop trigger').fill('290')
    await orders.locator('.price-change').getByRole('button', { name: 'Review' }).click()
    await orders.getByRole('button', { name: /^Send change/ }).click()
    await expect(says()).toContainText('Change sent, result not known yet')
    await working(both, '900.00', '300.00')
    for (const page of both) await expect(page.locator('.order-results')).not.toContainText(LOST)
  }))

test('two changes in a row after four of ten filled say the fills that are known, and what is not', () =>
  withLateReports(async ({ happens }) => {
    await sent()
    const both = await twoWindows()
    await happens('part')
    await expect((await ordersOf(both[1]!, 'Working'))).toContainText('6 of 10')
    await happens('hold', 'change Limit Limit 550', 'change Limit Limit 560')
    await expect(says()).toContainText('Changed to 560.00 · Live')
    await expect(says()).toContainText('was #1000001, #1000000 (4 of 10 filled, end not reported yet)')
    await working(both, '560.00 db')
    await happens('end')
    await expect(says()).toContainText('Changed to 560.00 · Cancelled')
    await working(both)
    for (const page of both) await expect((await ordersOf(page, 'All')).filter({ hasText: '400.00 db' })).toContainText('Replaced by #1000001, 4 of 10 filled · its end and any last fills not reported yet')
    await happens('release')
    await expect(says()).toContainText('was #1000001, #1000000 (4 of 10 filled)')
    for (const page of both) await expect((await ordersOf(page, 'All')).filter({ hasText: '400.00 db' })).toContainText('Cancelled, 4 of 10 filled')
  }))

// one report that disagrees with those before it, or lacks a part, leaves the order in doubt
test('an order cancelled by a report that lacks its legs keeps what filled, is no success, and says what is in doubt', () =>
  withLateReports(async ({ happens }) => {
    await sent()
    await expect(says()).toHaveClass(/ok-box/)
    const both = await twoWindows()
    await happens('part', 'blur Limit Cancelled')
    for (const page of both) {
      const row = await ordersOf(page, 'All')
      await expect(row).toContainText('Buy to Open 10 MSFT')
      await expect(row).toContainText('Cancelled, 4 of 10 filled, unconfirmed')
      await expect(row).toHaveAttribute('title', "Tastytrade's reports of it disagree: one can't be read (legs)")
    }
    await expect(says()).toHaveText('Sent #1000000 · Cancelled, 4 filled, unconfirmed')
    await expect(says()).toHaveClass(/warn-box/)
    await picture('cancelled-in-doubt')
  }))

test('a working order in doubt is not shown as sent and done: its result stays, and says so', () =>
  withLateReports(async ({ happens }) => {
    await sent()
    await happens('blur Limit Live')
    await expect(says()).toHaveText('Sent #1000000 · Live, unconfirmed')
    await expect(says()).toHaveClass(/warn-box/)
    await panel(a.page, 'ticket').getByRole('button', { name: 'New order' }).click()
    await expect(results(a.page)).toContainText('Sent #1000000 · Live, unconfirmed')
  }))

test('a stop of which one report says that it is a limit is not relied on, and its row says what is in doubt', () =>
  withLateReports(async ({ happens }) => {
    await sent(true)
    await happens('fill Limit')
    const both = await twoWindows()
    await working(both, '900.00', '300.00')
    await happens('blur Stop Live Limit 850')
    for (const page of both) {
      await expect(results(page)).toHaveCount(1)
      await expect(results(page)).toContainText('Stop loss not confirmed')
      await expect(page.locator('.order-results')).not.toContainText(LOST)
      const row = (await ordersOf(page, 'Working')).filter({ hasText: '300.00' })
      await expect(row).toContainText('Live, unconfirmed')
      await expect(row).toHaveAttribute('title', /disagree: .*the order type is Limit in the last one, and the price is 850 in the last one/)
    }
    await picture('stop-in-doubt')
  }))

for (const change of [false, true])
  test(`when tastytrade has no such ${change ? 'replacement' : 'order'}, the ticket and result stay unconfirmed`, () =>
    withLateReports(async ({ happens, reopen }) => {
      await sent()
      if (change) {
        const rows = await ordersOf(a.page, 'Working')
        await rows.getByText('400.00 db').click()
        const box = panel(a.page, 'orders')
        await box.getByLabel('New limit price').fill('410')
        await box.locator('.price-change').getByRole('button', { name: 'Review' }).click()
        await happens('hold')
        await box.getByRole('button', { name: /^Send change/ }).click()
        await expect(says()).toContainText('Changed to 410.00')
      }
      await happens('forget')
      const id = change ? '1000001' : '1000000'
      await expect.poll(() => a.page.evaluate(async (id) => (await window.tasty.intents()).some((i) => i.broker?.orders.some((o) => o.id === id && o.notFound)), id)).toBe(true)
      await expect(says()).toHaveClass(/warn-box/)
      await expect(says()).toHaveText(change ? 'Sent #1000000 · Live · change #1000001 unconfirmed' : 'Sent #1000000 · Live, unconfirmed')
      await working([a.page], ...(change ? ['400.00 db'] : []))
      await picture(change ? 'missing-change' : 'missing-order')
      if (!change) await panel(a.page, 'ticket').getByRole('button', { name: 'New order' }).click()
      const warning = change ? 'Change sent · Live, unconfirmed' : 'Sent #1000000 · Live, unconfirmed'
      await expect(results(a.page)).toContainText(warning)
      await reopen()
      await expect(results(a.page)).toContainText(warning)
      await results(a.page).getByRole('button', { name: 'Dismiss' }).click()
      await expect(results(a.page)).toHaveCount(0)
    }))

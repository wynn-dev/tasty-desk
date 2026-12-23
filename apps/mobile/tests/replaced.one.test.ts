import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { expect, test } from 'one/test'
import { exists, fixture, scrollTicket, shows, type, until } from './support/app'

// tastytrade changes an order by ending it and putting another in its place, and
// that the old one ended can be reported late: after the new one worked, filled or
// was cancelled. The old order never shows as working again.

type App = Awaited<ReturnType<typeof fixture>>

/** A server whose broker does what a test says (apps/desktop/scripts/late-reports.mjs), with a phone paired to it. */
async function withLateReports(run: (app: App, happens: (...what: string[]) => Promise<void>) => Promise<void>): Promise<void> {
  const child = spawn('bun', ['../desktop/scripts/late-reports.mjs'], { stdio: ['pipe', 'pipe', 'inherit'] })
  try {
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
    const read = async () => JSON.parse(String((await lines.next()).value))
    const [pair] = await read()
    const app = await fixture({ reset: '1', canvas: '0', biometry: 'pass', lock: '0', tradekey: '1', grid: 'text', pose: 'closed', tab: 'watch', pair })
    await run(app, async (...what) => {
      for (const x of what) {
        child.stdin.write(`${x}\n`)
        console.log(x, '→', (await read()).join(', '))
      }
    })
  } finally {
    child.stdin.end()
  }
}

/** One JPM for 100 from the ticket, or a bracket of it at the mid with a take profit at 400 and a stop at 50. The first order is 1000000. */
async function sent(app: App, bracket = false) {
  await until(app, exists(app, 'watch-add'), 'watchlist')
  await app.getByTestId('watch-add').tap()
  await until(app, exists(app, 'search-input'), 'search sheet')
  await app.getByTestId('search-input').fill('JPM')
  await until(app, exists(app, 'search-result-JPM'), 'JPM suggestion')
  await app.getByTestId('search-result-JPM').tap()
  await until(app, async () => (await app.getByTestId('symbol-strip').text()).includes('JPM'), 'JPM selected')
  await app.clock.advance(1000)
  await app.getByTestId('tab-trade').tap()
  await until(app, exists(app, 'ticket-buy-symbol'), 'empty ticket')
  await app.getByTestId('ticket-buy-symbol').tap()
  await until(app, exists(app, 'ticket-limit'), 'limit field')
  await scrollTicket(app, 'down')
  if (!bracket) await type(app, 'ticket-limit', '100')
  else {
    await app.getByTestId('ticket-bracket').tap()
    await until(app, exists(app, 'ticket-sl'), 'exits')
    await type(app, 'ticket-tp', '400')
    await type(app, 'ticket-sl', '50')
  }
  await app.getByTestId('ticket-review').tap()
  await until(app, exists(app, 'ticket-send'), 'reviewed order')
  await app.clock.advance(1000)
  await app.getByTestId('ticket-send').tap()
  await until(app, shows(app, 'Sent · order 1000000'), 'sent')
}

async function toOrders(app: App) {
  await app.clock.advance(1000)
  await app.getByTestId('tab-account').tap()
  await until(app, exists(app, 'tab-orders'), 'account')
  await app.getByTestId('tab-orders').tap()
}
/** Exactly these orders work: counted, and each one opens to its buttons. */
async function working(app: App, ...ids: string[]) {
  await until(app, async () => (await app.getByTestId('tab-orders').text()).toLowerCase() === `orders · ${ids.length}`, `${ids.length} working`)
  for (const id of ['1000000', '1000001', '1000002', '1000003']) expect(await app.getByTestId(`open-${id}`).count()).toBe(ids.includes(id) ? 1 : 0)
}

test(
  'replaced: after two changes the ticket says the last order filled, and none of the old ones works',
  () =>
    withLateReports(async (app, happens) => {
      await sent(app)
      await happens('hold', 'change Limit Limit 101')
      await until(app, shows(app, 'Working · order 1000001 · changed from 1000000 (end not reported yet)'), 'the first change')
      await happens('change Limit Limit 102')
      await until(app, shows(app, 'Working · order 1000002 · changed from 1000001, 1000000 (end not reported yet)'), 'the second change')
      await happens('fill')
      await until(app, shows(app, 'Filled · order 1000002 · changed from 1000001, 1000000 (end not reported yet)'), 'the fill')
      await toOrders(app)
      await working(app)
      await until(app, exists(app, 'done-1000000'), 'the old order under those that are over')
      expect(await shows(app, 'Was 100.00')()).toBe(true)
      await happens('release')
      await until(app, async () => !(await shows(app, 'Filled · order 1000002 · changed from 1000001, 1000000 (end not reported yet)')()), 'the late report')
      await working(app)
    }),
  { targets: ['ios'] }
)

for (const [what, changes, left, reads] of [
  ['was changed and then cancelled', ['change Stop Stop 45', 'end Stop'], ['1000001'], ' Ended: #1000003 Cancelled.'],
  ['became a limit', ['change Stop Limit 390'], ['1000001', '1000003'], '']
] as const)
  test(
    `replaced: a bracket whose stop ${what} says that no stop works`,
    () =>
      withLateReports(async (app, happens) => {
        await sent(app, true)
        await happens('fill Limit')
        await toOrders(app)
        await working(app, '1000001', '1000002')
        await happens('hold')
        for (const x of changes) {
          await happens(x)
          await until(app, async () => (await app.getByTestId('open-1000003').count()) === (x.startsWith('end') ? 0 : 1), x)
        }
        await working(app, ...left)
        const lost = `No stop loss is working for bracket #1000000 (JPM, …0001).${reads} #1000002 was replaced by #1000003; its end is not reported yet.`
        await until(app, shows(app, lost), 'the warning')
        expect(await app.getByTestId('lost-exit').count()).toBe(1)
        // dismissed: the late report is no new loss
        await app.getByTestId('lost-exit-close').tap()
        await until(app, async () => (await app.getByTestId('lost-exit').count()) === 0, 'dismissed')
        await happens('release')
        await app.clock.advance(1500)
        await working(app, ...left)
        expect(await app.getByTestId('lost-exit').count()).toBe(0)
      }),
    { targets: ['ios'] }
  )

test(
  'replaced: a new order that nobody saw work leaves it open whether the old one does, and says so',
  () =>
    withLateReports(async (app, happens) => {
      await sent(app)
      await happens('hold', 'miss', 'change Limit Limit 101', 'end')
      await until(app, shows(app, 'Not known whether it still works · order 1000000 · change 1000001 Cancelled'), 'the ticket')
      await toOrders(app)
      await working(app, '1000000')
      expect((await app.getByTestId('open-1000000').text()).includes('Not known whether it still works: it was changed to #1000001, which ended')).toBe(true)
      await happens('release')
      await working(app)
    }),
  { targets: ['ios'] }
)

test(
  'replaced: a change that was rejected or has no answer leaves the old order working',
  () =>
    withLateReports(async (app, happens) => {
      await sent(app)
      await toOrders(app)
      await working(app, '1000000')
      await happens('refuse Limit', 'lose')
      await until(app, exists(app, 'done-1000001'), 'the rejected change')
      await working(app, '1000000')
      await app.getByTestId('open-1000000').tap()
      await until(app, exists(app, 'change-1000000'), 'the order opened')
      await app.getByTestId('change-1000000').tap()
      await until(app, exists(app, 'change-input'), 'change price sheet')
      await type(app, 'change-input', '103')
      await app.getByTestId('change-review').tap()
      await until(app, exists(app, 'change-send'), 'reviewed change')
      await app.getByTestId('change-send').tap()
      await until(app, async () => (await app.getByTestId('change-send').count()) === 0, 'change sent')
      await app.clock.advance(6000)
      expect(await app.getByTestId('open-1000000').count()).toBe(1)
    }),
  { targets: ['ios'] }
)

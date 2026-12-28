import { expect, test } from 'one/test'
import { exists, fixture, layoutMode, openTab, pickInMenu, refixture, shows, type, until } from './support/app'
import { testServer } from './support/server'
import { simExpirations } from '../../server/src/sim/market'

type App = Awaited<ReturnType<typeof fixture>>

/** The strategies are in the navigation bar's menu. */
async function stageVertical(app: App): Promise<void> {
  await pickInMenu(app, 'Strategy', 'Call debit')
  await until(app, exists(app, 'open-ticket'), 'staged vertical')
}
/** The page has its strikes: the menu can build from them. */
const ready = (app: App) => until(app, exists(app, 'chain-expirations'), 'chain')
/** Pull the ticket down, as a person does to get back to the strikes. */
async function closeTicket(app: App): Promise<void> {
  const locator = app.getByTestId('ticket-sheet')
  await app.swipe({ locator, x: 180, y: 12 }, { locator, x: 180, y: 420 }, { durationMs: 200 })
  await until(app, async () => (await locator.count()) === 0, 'the ticket closed')
  await app.clock.advance(500)
}
/** SPY's price as the navigation bar gives it. */
const priceShown = async (app: App) => (await app.getByTestId('options-price').text()).trim()

// Build a vertical from the chain, see its risk graph, take it to the ticket.
test(
  'chain: stage a vertical, risk graph, ticket',
  async () => {
    const s = await testServer()
    const app = await fixture({ reset: '1', canvas: '0', biometry: 'pass', lock: '0', later: '1', grid: 'text', pose: 'closed', tab: 'options', pair: s.pairLink() })
    await ready(app)
    await stageVertical(app)
    await pickInMenu(app, 'Strategy', 'Show risk')
    await until(app, shows(app, 'Most you make'), 'risk graph')
    expect(await app.getByText('Breakeven').count()).toBe(1)
    await app.getByTestId('risk-close').tap()
    await until(app, async () => (await app.getByText('Most you make').count()) === 0, 'risk sheet closed')
    await app.getByTestId('open-ticket').tap()
    await until(app, exists(app, 'ticket-review'), 'ticket')
    // the vertical, leg by leg
    const legs = [await app.getByTestId('leg-side-0').text(), await app.getByTestId('leg-side-1').text()]
    console.log('ticket legs:', JSON.stringify(legs))
    expect(legs.filter((l) => /^Buy 1 .* call$/.test(l)).length).toBe(1)
    expect(legs.filter((l) => /^Sell 1 .* call$/.test(l)).length).toBe(1)
  },
  { targets: ['ios'] }
)

// The staged option's underlying has no quote yet when the sheet opens: the graph is drawn once it comes.
test(
  'chain: the risk graph of a symbol first quoted by its own sheet',
  async () => {
    const s = await testServer()
    const app = await fixture({ reset: '1', canvas: '0', biometry: 'pass', lock: '0', later: '1', grid: 'text', pose: 'closed', tab: 'options', pair: s.pairLink() })
    await ready(app)
    await refixture(app, { leg: 'IBM   270108C00375000' })
    await until(app, exists(app, 'open-ticket'), 'staged leg')
    await pickInMenu(app, 'Strategy', 'Show risk')
    await until(app, exists(app, 'risk-graph'), 'quote of the underlying')
    await until(app, exists(app, 'risk-plot'), 'risk graph drawn')
    // it would stand over the next test's app
    await app.getByTestId('risk-close').tap()
    await until(app, async () => (await app.getByTestId('risk-graph').count()) === 0, 'risk sheet closed')
  },
  { targets: ['ios'] }
)

// Four legs over two expirations are too long for the bar: it counts them, and a tap shows each in the ticket.
test(
  'chain: legs that do not fit the bar whole are counted, and all in the ticket',
  async () => {
    const s = await testServer()
    const app = await fixture({ reset: '1', canvas: '0', biometry: 'pass', lock: '0', later: '1', grid: 'text', pose: 'closed', tab: 'options', pair: s.pairLink() })
    await ready(app)
    await refixture(app, { leg: '-SPXW  270108C06850000,-SPXW  270108P06850000,SPX   270115C06850000,SPX   270115P06850000' })
    await until(app, exists(app, 'staged-count'), 'the count')
    // the runner sees no words inside a button: its spoken name starts with those on it
    const count = await app.getByTestId('staged-count').text()
    console.log('count:', JSON.stringify(count))
    expect(/^SPX 4 legs: Sell SPXW 6850 call/.test(count)).toBe(true)
    await app.getByTestId('staged-count').tap()
    await until(app, exists(app, 'ticket-review'), 'ticket')
    const legs = await Promise.all([0, 1, 2, 3].map((n) => app.getByTestId(`leg-side-${n}`).text()))
    console.log('ticket legs:', JSON.stringify(legs))
    // two dates and two roots: every leg says its own
    expect(legs.slice(0, 2).every((l) => /SPXW/.test(l) && /Jan 8|01\/08/.test(l))).toBe(true)
    expect(legs.slice(2).every((l) => /SPX\b/.test(l) && /Jan 15|01\/15/.test(l))).toBe(true)
  },
  { targets: ['ios'] }
)

// The server's lines above the button name the contract with the words that are signed, never by its code.
test(
  'ticket: the review of an option names its contract as the button under it does',
  async () => {
    const s = await testServer()
    const app = await fixture({ reset: '1', canvas: '0', biometry: 'pass', lock: '0', tradekey: '1', later: '1', grid: 'text', pose: 'closed', tab: 'options', pair: s.pairLink() })
    await ready(app)
    await refixture(app, { leg: 'IBM   270108C00375000' })
    await until(app, exists(app, 'open-ticket'), 'staged leg')
    await app.getByTestId('open-ticket').tap()
    await until(app, exists(app, 'ticket-limit'), 'ticket')
    await type(app, 'ticket-limit', '1')
    await app.getByTestId('ticket-review').tap()
    await until(app, exists(app, 'ticket-send'), 'reviewed order')
    await until(app, shows(app, 'Buy to open 1 IBM 01/08/27 375C'), 'the review names it in words')
    const button = await app.getByTestId('ticket-send').text()
    console.log('send button:', JSON.stringify(button))
    expect(/^Send with Face ID BUY TO OPEN 1 IBM 01\/08\/27 375C, LMT 1\.00, DAY, SIM/.test(button)).toBe(true)
  },
  { targets: ['ios'] }
)

/** A put at the money, in view and in no call spread. */
async function putAtTheMoney(app: App): Promise<string> {
  const spot = Number(await priceShown(app))
  for (let d = 0; d < 12; d++)
    for (const strike of [Math.round(spot) - d, Math.round(spot) + d]) if (await app.getByTestId(`ask-P-${strike}`).count()) return `ask-P-${strike}`
  throw new Error(`no strike near ${spot}`)
}
/** Undo stands in the bar for a few seconds after a tap took the order's place. Not seen, the bar says whether the tap was lost. */
async function undoOffered(app: App, what: string): Promise<void> {
  await until(app, exists(app, 'staged-undo'), what).catch(async (e: Error) => {
    throw new Error(`${e.message}; the bar has ${await app.getByTestId('staged-count').text().catch(() => 'no order')}`)
  })
}
const legsIn = async (app: App) => {
  let n = 0
  while (await app.getByTestId(`leg-side-${n}`).count()) n++
  return n
}

// Several legs belongs to the order: whatever the screen does, the next strike still joins the spread.
test(
  'chain: several legs stay on through leaving, turning and folding, until the order is cleared',
  async () => {
    const s = await testServer()
    const app = await fixture({ reset: '1', canvas: '0', biometry: 'pass', lock: '0', tradekey: '1', grid: 'text', pose: 'closed', tab: 'options', pair: s.pairLink() })
    await ready(app)
    await stageVertical(app)
    await pickInMenu(app, 'Strategy', 'Pick several legs')

    await openTab(app, 'chart')
    await refixture(app, { tab: 'options' })
    await until(app, exists(app, 'open-ticket'), 'chain again')
    await app.getByTestId('open-ticket').tap()
    await until(app, exists(app, 'ticket-limit'), 'ticket')
    expect(await legsIn(app)).toBe(2)
    await closeTicket(app)
    for (const [pose, mode] of [
      ['flat', 'desk-3'],
      ['upright', 'desk-2'],
      ['closed', 'compact']
    ]) {
      await refixture(app, { pose })
      await until(app, async () => (await layoutMode(app)) === mode, mode)
    }
    await until(app, exists(app, 'open-ticket'), 'the vertical, folded again')
    await app.clock.advance(1500)
    await app.getByTestId(await putAtTheMoney(app)).tap()
    await app.clock.advance(500)
    // it joined, so there is nothing to undo
    expect(await app.getByTestId('staged-undo').count()).toBe(0)
    await app.getByTestId('open-ticket').tap()
    await until(app, exists(app, 'leg-side-2'), 'the put as the third leg')
    expect(await legsIn(app)).toBe(3)

    // the order cleared: the next one starts without it
    await closeTicket(app)
    await pickInMenu(app, 'Strategy', 'Clear legs')
    await until(app, async () => !(await exists(app, 'staged-bar')()), 'chain, nothing staged')
    await stageVertical(app)
    await app.getByTestId(await putAtTheMoney(app)).tap()
    await undoOffered(app, 'the put took its place')
  },
  { targets: ['ios'] }
)

// Without several legs on, a strike takes the order's place, and Undo brings that back as it was.
test(
  'chain: a tap that replaces the staged order offers Undo, with the price it had',
  async () => {
    const s = await testServer()
    const app = await fixture({ reset: '1', canvas: '0', biometry: 'pass', lock: '0', tradekey: '1', grid: 'text', pose: 'closed', tab: 'options', pair: s.pairLink() })
    await ready(app)
    await stageVertical(app)
    await app.getByTestId('open-ticket').tap()
    await until(app, exists(app, 'ticket-limit'), 'ticket')
    // The price field appears while the sheet is still sliding into place.
    await app.clock.advance(800)
    await type(app, 'ticket-limit', '1.23')
    // the number pad covers what the fixture is typed in
    await app.getByTestId('ticket-keys-close').tap()
    await app.clock.advance(600)
    await closeTicket(app)
    await until(app, exists(app, 'open-ticket'), 'chain again')
    await app.clock.advance(1000)
    await app.getByTestId(await putAtTheMoney(app)).tap()
    await undoOffered(app, 'Undo')
    await app.getByTestId('staged-undo').tap()
    await until(app, async () => (await app.getByTestId('staged-undo').count()) === 0, 'the vertical is back')
    await app.getByTestId('open-ticket').tap()
    await until(app, exists(app, 'ticket-review'), 'ticket again')
    expect(await legsIn(app)).toBe(2)
    await app.getByTestId('ticket-review').tap()
    await until(app, exists(app, 'ticket-send'), 'reviewed order')
    const button = await app.getByTestId('ticket-send').text()
    console.log('send button:', JSON.stringify(button))
    expect(/^Send with Face ID BUY TO OPEN 1 SPY [\d/]+ [\d.]+\/[\d.]+C VERTICAL, LMT 1\.23 DB, DAY, SIM/.test(button)).toBe(true)
  },
  { targets: ['ios'] }
)

// The lines at the price and at one sigma lie over the strikes as text; a finger on one means the price under it.
test(
  'chain: a tap on the line at the price picks the bid or ask it crosses',
  async () => {
    const s = await testServer()
    const app = await fixture({ reset: '1', canvas: '0', biometry: 'pass', lock: '0', later: '1', grid: 'text', pose: 'closed', tab: 'options', pair: s.pairLink() })
    await ready(app)
    await until(app, exists(app, 'chain-atm'), 'the line')
    await app.clock.advance(1000)
    // the puts' bid and ask in turn: each tap that counts changes the leg's side
    let counted = 0
    for (let n = 0; n < 6; n++) {
      const at = { locator: app.getByTestId('chain-atm'), x: n % 2 ? 300 : 220, y: 1 }
      await app.touch([
        { phase: 'down', atMs: 0, point: at },
        { phase: 'up', atMs: 60, point: at }
      ])
      await app.clock.advance(600)
      const leg = await app.getByTestId('staged-count').text().catch(() => '')
      if (leg.startsWith(n % 2 ? 'Buy' : 'Sell')) counted++
    }
    // now and then the line is between two rows
    console.log('taps on the line that counted:', counted)
    expect(counted >= 5).toBe(true)
  },
  { targets: ['ios'] }
)

// Scrolled away from the price, its place is in the strikes' heading: over no strike.
test(
  'chain: out of view, the price stands in the heading and no strike is covered',
  async () => {
    const s = await testServer()
    const app = await fixture({ reset: '1', canvas: '0', biometry: 'pass', lock: '0', tradekey: '1', grid: 'canvas', pose: 'iphone', tab: 'options', symbol: 'NVDA', pair: s.pairLink() })
    await until(app, exists(app, 'chain-canvas-centre'), 'chain')
    // one with enough strikes to scroll the price out of view
    await app.getByTestId(`exp-${simExpirations('NVDA')[3].date}`).tap()
    await app.clock.advance(1500)
    expect(await app.getByTestId('chain-price-away').count()).toBe(0)
    for (let i = 0; i < 4; i++) {
      await app.swipe({ x: 200, y: 400 }, { x: 200, y: 640 }, { durationMs: 250 })
      await app.clock.advance(800)
    }
    await until(app, exists(app, 'chain-price-away'), 'the price in the heading')
    // the same price as in the navigation bar, further down
    const away = async () => {
      const said = await app.getByTestId('chain-price-away').text()
      return /↓|further down/.test(said) && said.includes(await priceShown(app))
    }
    await until(app, away, 'which way it is, and what')
  },
  { targets: ['ios'] }
)

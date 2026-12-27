import { expect, test } from 'one/test'
import { exists, fixture, refixture, shows, until } from './support/app'
import { testServer } from './support/server'

type App = Awaited<ReturnType<typeof fixture>>

async function desk(): Promise<App> {
  const s = await testServer()
  return fixture({ reset: '1', canvas: '0', biometry: 'pass', lock: '0', later: '1', pose: 'closed', pair: s.pairLink() })
}

/** The lock has a window of its own, which the runner waits for in vain after a touch: the steps below check what the touch did. */
const tapUnlock = (app: App) =>
  app.getByTestId('unlock').tap().catch((e: Error) => {
    if (!e.message.includes('did not settle')) throw e
  })

/** Locked: the first prompt was cancelled, the second finds no match, the third does. */
async function unlockInThree(app: App) {
  await until(app, shows(app, 'Tasty Desk is locked'), 'the lock screen')
  await app.clock.advance(800)
  // the runner still counts the desk beneath: the lock's own window hides it from iOS (see the README)
  expect(await app.getByText('Password').count()).toBe(0)
  await tapUnlock(app)
  await until(app, shows(app, 'Not recognized. Try again.'), 'no match')
  expect(await app.getByText('Tasty Desk is locked').count()).toBe(1)
  expect(await app.getByText('Try again').count()).toBe(1)
  await tapUnlock(app)
  await until(app, async () => (await app.getByText('Tasty Desk is locked').count()) === 0, 'unlocked')
}

// Face ID / Touch ID lock with stubbed biometrics (test builds only). Once the
// lock was touched the runner settles on no later touch: each case ends there.
test(
  'lock: hides the desk until biometrics pass, never asks for a password',
  async () => {
    const app = await desk()
    // the lock screen covers the fixture control: it locks a little after it was asked to
    await refixture(app, { biometry: 'fail,wrong,pass', lockin: '3000' })
    await unlockInThree(app)
    await until(app, exists(app, 'page-lists'), 'the desk')
  },
  { targets: ['ios'] }
)

test(
  'lock: Settings stays open through a lock',
  async () => {
    const app = await desk()
    await refixture(app, { tab: 'portfolio', biometry: 'fail,wrong,pass', lockin: '8000' })
    await app.getByRole('button', { name: 'Settings' }).tap()
    await until(app, exists(app, 'settings-conn'), 'Settings')
    await unlockInThree(app)
    await until(app, exists(app, 'settings-conn'), 'Settings, still open')
  },
  { targets: ['ios'] }
)

test(
  'lock: an open ticket sheet is still open after it',
  async () => {
    const app = await desk()
    await refixture(app, { biometry: 'fail,wrong,pass', lockin: '8000', tab: 'ticket' })
    await until(app, exists(app, 'ticket-sheet'), 'the ticket sheet')
    await unlockInThree(app)
    await until(app, exists(app, 'ticket-sheet'), 'the same ticket sheet')
  },
  { targets: ['ios'] }
)

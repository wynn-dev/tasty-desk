import { expect, test } from 'one/test'
import { exists, fixture, refixture, shows, until } from './support/app'
import { testServer } from './support/server'

type App = Awaited<ReturnType<typeof fixture>>

/** Locked: the first prompt was cancelled, the second finds no match, the third does. */
async function unlockInThree(app: App) {
  await until(app, shows(app, 'Locked'), 'the lock screen')
  await app.clock.advance(800)
  for (const id of ['tab-watch', 'open-settings', 'unpair']) expect(await app.getByTestId(id).count()).toBe(0)
  expect(await app.getByText('Password').count()).toBe(0)
  await app.getByTestId('unlock').tap()
  await until(app, shows(app, 'Not recognized. Try again.'), 'no match')
  expect(await app.getByText('Locked').count()).toBe(1)
  await app.getByTestId('unlock').tap()
  await until(app, async () => (await app.getByText('Locked').count()) === 0, 'unlocked')
}

// Face ID / Touch ID lock with stubbed biometrics (test builds only).
test(
  'lock: hides the desk and an open sheet until biometrics pass, never asks for a password',
  async () => {
    const s = await testServer()
    const app = await fixture({ reset: '1', canvas: '0', biometry: 'pass', lock: '0', later: '1', pose: 'closed', pair: s.pairLink() })

    // the lock screen covers the fixture control: it locks a little after it was asked to
    await refixture(app, { biometry: 'fail,wrong,pass', lockin: '3000' })
    await unlockInThree(app)
    await until(app, exists(app, 'tab-watch'), 'the desk')

    await refixture(app, { biometry: 'fail,wrong,pass', lockin: '8000' })
    await app.getByTestId('open-settings').tap()
    await until(app, exists(app, 'unpair'), 'Settings')
    await unlockInThree(app)
    await until(app, exists(app, 'unpair'), 'Settings, still open')
  },
  { targets: ['ios'] }
)

import { expect, test } from 'one/test'
import { exists, fixture, refixture, shows, until } from './support/app'
import { testServer } from './support/server'

// Face ID / Touch ID lock with stubbed biometrics (test builds only).
test(
  'lock: covers the app until biometrics pass, never asks for a password',
  async () => {
    const s = await testServer()
    const app = await fixture({ reset: '1', canvas: '0', biometry: 'pass', lock: '0', later: '1', pose: 'closed', pair: s.pairLink() })
    await refixture(app, { biometry: 'fail', lock: '1' })
    await until(app, shows(app, 'Locked'), 'lock cover')
    await app.getByTestId('unlock').tap()
    await app.clock.advance(800)
    expect(await app.getByText('Locked').count()).toBe(1)
    expect(await app.getByText('Password').count()).toBe(0)

    // the cover hides the fixture control; flip the stub through it anyway (it sits above the cover)
    await refixture(app, { biometry: 'pass' })
    await app.getByTestId('unlock').tap()
    await until(app, async () => (await app.getByText('Locked').count()) === 0, 'unlocked')
    expect(await app.getByTestId('tab-watch').count()).toBe(1)
  },
  { targets: ['ios'] }
)

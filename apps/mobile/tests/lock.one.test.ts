import { expect, test } from 'one/test'
import { exists, fixture, shows, until } from './support/app'
import { testServer } from './support/server'

// Face ID / Touch ID lock with stubbed biometrics (test builds only).
test(
  'lock: covers the app until biometrics pass, never asks for a password',
  async () => {
    const s = await testServer()
    await fixture({ reset: '1', biometry: 'pass', lock: '0', later: '1', pose: 'closed', pair: s.pairLink() })
    const app = await fixture({ biometry: 'fail', lock: '1' })
    await until(app, shows(app, 'Locked'), 'lock cover')
    await app.getByTestId('unlock').tap()
    await app.clock.advance(800)
    expect(await app.getByText('Locked').count()).toBe(1)
    expect(await app.getByText('Password').count()).toBe(0)

    const again = await fixture({ biometry: 'pass' })
    await until(again, exists(again, 'unlock'), 'unlock button')
    await again.getByTestId('unlock').tap()
    await until(again, async () => (await again.getByText('Locked').count()) === 0, 'unlocked')
    expect(await again.getByTestId('tab-watch').count()).toBe(1)
  },
  { targets: ['ios'] }
)

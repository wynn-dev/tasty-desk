import { EventEmitter } from 'node:events'
import { expect, test, vi } from 'vitest'

const events = new EventEmitter()
vi.mock('../src/renderer/src/api', () => ({
  tasty: {
    on: events.on.bind(events),
    intents: async () => [],
    agentStatus: async () => null,
    init: async () => {
      for (const event of ['status', 'settings', 'account', 'lock', 'freshness', 'userState']) {
        expect(events.listenerCount(event), event).toBe(1)
      }
      const boot = {
        status: { sessionId: 0, server: { state: 'unpaired' }, readOnly: false },
        settings: { readOnly: false },
        account: { accounts: [] },
        lock: { locked: false },
        freshness: { live: false },
        quotes: [],
        userState: [{ key: 'drawing', value: 'old' }]
      }
      // Main pushes these after taking the snapshot but before its reply reaches the window.
      events.emit('status', { sessionId: 1, server: { state: 'connected' }, readOnly: true })
      events.emit('settings', { readOnly: true })
      events.emit('account', { accountNumber: 'sim' })
      events.emit('freshness', { live: true })
      events.emit('userState', { key: 'drawing', deleted: true })
      events.emit('lock', { locked: false })
      events.emit('lock', { locked: true })
      return { boot }
    }
  }
}))

test('startup keeps lock, read-only and account changes that race the snapshot', async () => {
  const { initAppStores, lockBox, statusBox, settingsBox, accountBox, freshnessBox } = await import('../src/renderer/src/store/app')
  const { getUserState } = await import('../src/renderer/src/store/userState')
  await initAppStores()
  expect(lockBox.get()?.locked).toBe(true)
  expect(settingsBox.get()?.readOnly).toBe(true)
  expect(statusBox.get()?.readOnly).toBe(true)
  expect(statusBox.get()?.server?.state).toBe('connected')
  expect(accountBox.get().accountNumber).toBe('sim')
  expect(freshnessBox.get().live).toBe(true)
  expect(getUserState('drawing')).toBeUndefined()

  events.emit('lock', { locked: false })
  events.emit('settings', { readOnly: false })
  expect(lockBox.get()?.locked).toBe(false)
  expect(settingsBox.get()?.readOnly).toBe(false)
})

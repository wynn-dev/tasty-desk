import { EventEmitter } from 'node:events'
import type { AgentSettings } from '@shared/types'
import { beforeEach, expect, test, vi } from 'vitest'

const events = new EventEmitter()
const agentStatus = vi.fn()
const updateAgent = vi.fn()
beforeEach(() => {
  events.removeAllListeners()
  vi.resetModules()
  agentStatus.mockReset().mockResolvedValue(null)
  updateAgent.mockReset()
})
vi.mock('../src/renderer/src/api', () => ({
  tasty: {
    on: events.on.bind(events),
    intents: async () => [],
    agentStatus,
    updateAgent,
    setDraft: () => {},
    init: async () => {
      for (const event of ['status', 'settings', 'account', 'lock', 'freshness', 'userState']) {
        expect(events.listenerCount(event), event).toBe(1)
      }
      const boot = {
        status: { sessionId: 0, server: { state: 'unpaired' }, readOnly: false },
        settings: { readOnly: false },
        look: 'graphite',
        account: { accounts: [], positions: [], orders: [] },
        lock: { locked: false },
        freshness: { live: false },
        quotes: [],
        userState: [{ key: 'drawing', value: 'old' }]
      }
      // Main pushes these after taking the snapshot but before its reply reaches the window.
      events.emit('status', { sessionId: 1, server: { state: 'connected' }, readOnly: true })
      events.emit('settings', { readOnly: true })
      events.emit('account', { accountNumber: 'sim', positions: [], orders: [] })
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

function delayedReply() {
  let resolve!: (status: unknown) => void
  const promise = new Promise((done) => (resolve = done))
  return { promise, resolve }
}

test('late connection and save replies cannot undo newer agent edits', async () => {
  const store = await import('../src/renderer/src/store/app')
  const off = { settings: { enabled: false, permissions: {} } }
  const on = { settings: { enabled: true, permissions: {} } }
  const connected = delayedReply()
  agentStatus.mockReturnValueOnce(connected.promise)
  await store.initAppStores()
  expect(agentStatus).toHaveBeenCalled()
  events.emit('agentStatus', off)

  const enabled = delayedReply()
  updateAgent.mockReturnValueOnce(enabled.promise)
  const enabling = store.updateAgent({ enabled: true })
  connected.resolve(off)
  await connected.promise
  expect(store.agentBox.get()?.settings.enabled).toBe(true)

  const permissions = { 'orders:place': true } as AgentSettings['permissions']
  const saved = { settings: { enabled: true, permissions } }
  const placed = delayedReply()
  updateAgent.mockReturnValueOnce(placed.promise)
  const permitting = store.updateAgent({ permissions })
  events.emit('agentStatus', on)
  expect(store.agentBox.get()?.settings.permissions['orders:place']).toBe(true)
  enabled.resolve(on)
  await enabling
  expect(store.agentBox.get()?.settings.permissions['orders:place']).toBe(true)
  events.emit('agentStatus', saved)
  placed.resolve(saved)
  await permitting
  expect(store.agentBox.get()?.settings).toEqual(saved.settings)
})

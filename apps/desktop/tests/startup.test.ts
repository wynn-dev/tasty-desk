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
  let reject!: (error: Error) => void
  const promise = new Promise((done, fail) => ((resolve = done), (reject = fail)))
  return { promise, resolve, reject }
}

const agent = (settingsVersion: string, settings: Partial<AgentSettings>) => ({ settingsVersion, settings })
const link = (state: string) => events.emit('status', { sessionId: 1, server: { state } })
async function connectedStore(status: unknown) {
  const store = await import('../src/renderer/src/store/app')
  agentStatus.mockResolvedValue(status)
  await store.initAppStores()
  await vi.waitFor(() => expect(store.agentBox.get()).toEqual(status))
  return store
}
const loose = agent('1', { requireApproval: false, maxNotional: 1000 })
const strict = agent('2', { requireApproval: true, maxNotional: 1000 })

test('an agent setting stays as the server has it until the server confirms the change', async () => {
  const store = await connectedStore(loose)
  const answer = delayedReply()
  updateAgent.mockReturnValueOnce(answer.promise)
  const saving = store.updateAgent({ requireApproval: true })
  expect(store.agentBox.get()).toEqual(loose)
  expect(store.agentEdits.get()).toEqual([{ requireApproval: true }])
  answer.resolve(strict)
  await saving
  expect(store.agentBox.get()).toEqual(strict)
  expect(store.agentEdits.get()).toEqual([])
})

test('a change without an answer stays pending until the server is asked what holds, and is unknown if it does not say', async () => {
  const store = await connectedStore(strict)
  for (const [says, holds] of [[async () => loose, loose], [async () => Promise.reject(new Error('timeout')), null]] as const) {
    events.emit('agentStatus', strict)
    const [answer, read] = [delayedReply(), delayedReply()]
    updateAgent.mockReturnValueOnce(answer.promise)
    agentStatus.mockReturnValueOnce(read.promise.then(says))
    const saving = store.updateAgent({ requireApproval: false })
    answer.reject(new Error('The server did not answer in time.'))
    await vi.waitFor(() => expect(agentStatus).toHaveBeenCalled())
    await Promise.resolve()
    expect(store.agentEdits.get()).toHaveLength(1)
    read.resolve(null)
    await expect(saving).rejects.toThrow('in time')
    expect(store.agentBox.get()).toEqual(holds)
    expect(store.agentEdits.get()).toEqual([])
  }
})

test('a late answer never replaces a newer push, and an older push never hides what was saved', async () => {
  const store = await connectedStore(loose)
  const newer = agent('3', { requireApproval: true, maxNotional: 5 })
  for (const push of [newer, { ...loose, audit: [] }]) {
    const answer = delayedReply()
    updateAgent.mockReturnValueOnce(answer.promise)
    const saving = store.updateAgent({ requireApproval: true })
    events.emit('agentStatus', push)
    agentStatus.mockResolvedValueOnce(newer)
    answer.resolve(strict)
    await saving
    expect(store.agentBox.get()).toEqual(newer)
  }
})

test('a first read still under way when the link drops leaves the settings unknown', async () => {
  const store = await import('../src/renderer/src/store/app')
  const old = delayedReply()
  agentStatus.mockReturnValueOnce(old.promise)
  await store.initAppStores()
  await vi.waitFor(() => expect(agentStatus).toHaveBeenCalledTimes(1))
  link('connecting')
  old.resolve(strict)
  await old.promise
  await Promise.resolve()
  expect(store.agentBox.get()).toBeNull()
})

test('agent settings are unknown while disconnected, and a read from before does not bring them back', async () => {
  const store = await connectedStore(strict)
  const old = delayedReply()
  agentStatus.mockReturnValueOnce(old.promise)
  const reading = store.refreshAgent()
  link('connecting')
  expect(store.agentBox.get()).toBeNull()
  old.resolve(strict)
  await reading
  expect(store.agentBox.get()).toBeNull()
  agentStatus.mockResolvedValue(loose)
  link('connected')
  await vi.waitFor(() => expect(store.agentBox.get()).toEqual(loose))
})

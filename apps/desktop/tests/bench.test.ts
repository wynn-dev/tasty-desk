import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ConnectionStatus } from '../src/shared/types'

const app = { isPackaged: false }
const store = { server: undefined as { url: string } | undefined, flush: vi.fn() }
vi.mock('electron', () => ({ app, BrowserWindow: {}, ipcMain: {} }))
vi.mock('../src/main/settings', () => ({ store }))

const bench = await import('../src/main/bench')

describe('benchmark mode stays off real desks (round 3, finding 6)', () => {
  let env = 'mock'
  const link = { connectionStatus: () => ({ env }) as ConnectionStatus, forget: vi.fn() }

  beforeEach(() => {
    app.isPackaged = false
    store.server = undefined
    env = 'mock'
    vi.clearAllMocks()
    vi.stubEnv('TASTY_BENCH', '1')
  })

  it('is not available in a packaged build', () => {
    expect(bench.benchEnabled()).toBe(true)
    app.isPackaged = true
    expect(bench.benchEnabled()).toBe(false)
  })

  it('refuses a saved pairing without connecting or replacing it', async () => {
    store.server = { url: 'https://desk.example.com' }
    const pair = vi.fn(async () => true)
    await expect(bench.pairBench(link, pair)).rejects.toThrow(/saved pairing/)
    expect(pair).not.toHaveBeenCalled()
    expect(link.forget).not.toHaveBeenCalled()
  })

  it('needs a pairing of its own', async () => {
    await expect(bench.pairBench(link, async () => false)).rejects.toThrow(/TASTY_DESK_PAIR/)
  })

  it('refuses, and forgets, a server that is not the simulator', async () => {
    for (env of ['production', 'sandbox', 'unknown']) await expect(bench.pairBench(link, async () => true)).rejects.toThrow(/simulator/)
    expect(link.forget).toHaveBeenCalledTimes(3)
    expect(store.flush).toHaveBeenCalledTimes(3)
  })

  it('runs on a fresh simulator pairing', async () => {
    await expect(bench.pairBench(link, async () => true)).resolves.toBeUndefined()
    expect(link.forget).not.toHaveBeenCalled()
  })
})

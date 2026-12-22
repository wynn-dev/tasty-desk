import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { startServer, pairClient, type Harness, type TestClient } from './helpers'

describe('test clients', () => {
  let h: Harness
  let a: TestClient
  let b: TestClient
  beforeAll(async () => {
    h = await startServer()
    a = await pairClient(h, ['read', 'admin'])
    b = await pairClient(h, ['read'])
  })
  afterAll(async () => {
    a.client.close()
    b.client.close()
    await h.close()
  })

  // Bun's `.rejects` waits by running the event loop on the spot. Reached from inside a socket's message
  // callback, that overwrote the frames still being parsed and dropped the socket with a 1002.
  it('keep their connection when a test waits with .rejects right after a reply', async () => {
    const states: string[] = []
    const off = a.client.on('state', (s) => states.push(s.state))
    for (let round = 0; round < 40; round++) {
      // Many replies share one read; the test goes on after the first, with the rest still unparsed.
      const replies = Array.from({ length: 40 }, () => a.client.call('devices.list'))
      await replies[0]
      const others = Array.from({ length: 40 }, () => b.client.call('devices.list'))
      for (const p of others) p.catch(() => {})
      await expect(others[0]).rejects.toThrow(/admin/)
      await Promise.all(replies)
    }
    off()
    expect(states).toEqual([])
    expect(a.client.state).toBe('ready')
  })
})

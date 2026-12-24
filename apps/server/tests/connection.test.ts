import { expect, it, spyOn, vi } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ApiError } from '@tasty-desk/core'
import { CLOSE, WS_PATH, wsUrl } from '@tasty-desk/protocol'
import { defaultConfig } from '../src/config'
import { Store } from '../src/db'
import { SecretBox } from '../src/secrets'
import { saveCredentials, ServerSession } from '../src/session'
import { startServer } from './helpers'

for (const failure of [
  new ApiError('Service unavailable', 503),
  new ApiError('An invalid response was received from the upstream server', 502),
  new ApiError('HTTP 401', 401),
  new ApiError('HTTP 400', 400),
  'incomplete order list'
]) {
  it(`retries after 30 seconds when loading accounts fails with ${failure}`, async () => {
    const h = await startServer()
    const { session } = h.server
    try {
      await session.start()
      const sim = session.sim!
      const request = sim.request
      sim.request = async <T>(_: string, path: string) => {
        if (failure instanceof ApiError) throw failure
        const items = path === '/customers/me/accounts' ? [{ account: { 'account-number': 'A1' }, 'authority-level': 'owner' }]
          : path.endsWith('/orders/live') ? [{ id: 1240077 }] : []
        return { data: { items } } as T
      }
      vi.useFakeTimers()
      await session.restart()
      expect(session.status.apiError).toContain(typeof failure === 'string' ? '1240077' : failure.message)
      sim.request = request
      const gen = session.brokerageGen
      vi.advanceTimersByTime(29_999)
      expect(session.brokerageGen).toBe(gen)
      vi.advanceTimersByTime(1)
      vi.useRealTimers()
      await session.start() // join the scheduled restart
      expect(session.brokerageGen).toBe(gen + 1)
      expect(session.status.api).toBe('connected')
    } finally {
      vi.useRealTimers()
      await h.close()
    }
  })
}

for (const { status, refresh } of [{ status: 400 }, { status: 401 }, { status: 401, refresh: true }]) {
  it(`stops on a refused ${refresh ? 'refresh' : 'login'} (HTTP ${status}) and keeps the broker's message`, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tdsrv-login-'))
    const store = new Store(dir)
    const box = SecretBox.fromKey(new Uint8Array(32))
    const config = defaultConfig(dir, { env: 'sandbox', dataDir: dir })
    saveCredentials(store, box, 'sandbox', { clientSecret: 'fake', refreshToken: 'fake' })
    const session = new ServerSession({ config, store, box, forceReadOnly: true })
    const stub = spyOn(globalThis, 'fetch')
    if (refresh) {
      stub.mockResolvedValueOnce(Response.json({ access_token: 'fake' }))
      stub.mockResolvedValueOnce(Response.json({}, { status: 401 })) // accounts GET forces a fresh token
    }
    stub.mockResolvedValue(Response.json({ error: { message: 'Credentials rejected' } }, { status }))
    try {
      vi.useFakeTimers()
      await session.start()
      vi.advanceTimersByTime(90_000)
      expect(stub).toHaveBeenCalledTimes(refresh ? 3 : 1)
      expect(String(stub.mock.calls.at(-1)![0])).toEndWith('/oauth/token')
      expect(session.status).toMatchObject({ api: 'error', apiError: 'Credentials rejected' })
    } finally {
      session.stop()
      vi.useRealTimers()
      stub.mockRestore()
      store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
}

it('closes a slow sign-in with a retryable timeout at 15 seconds', async () => {
  const h = await startServer()
  try {
    await h.server.session.start()
    vi.useFakeTimers()
    const ws = new WebSocket(wsUrl(h.url, WS_PATH))
    const closed = new Promise<number>((resolve) => { ws.onclose = (e) => resolve(e.code) })
    await new Promise<void>((resolve) => { ws.onmessage = () => resolve() })
    vi.advanceTimersByTime(15_000)
    expect(await closed).toBe(CLOSE.timeout)
  } finally {
    vi.useRealTimers()
    await h.close()
  }
})

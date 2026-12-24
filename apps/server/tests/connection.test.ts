import { expect, it, spyOn, vi } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AccountStreamer, ApiError } from '@tasty-desk/core'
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

// Exercise the real token and account requests with a scripted fetch and no sockets.
function fakeLogin() {
  const dir = mkdtempSync(join(tmpdir(), 'tdsrv-login-'))
  const store = new Store(dir)
  const box = SecretBox.fromKey(new Uint8Array(32))
  const config = defaultConfig(dir, { env: 'sandbox', dataDir: dir })
  saveCredentials(store, box, 'sandbox', { clientSecret: 'fake', refreshToken: 'fake' })
  const session = new ServerSession({ config, store, box, forceReadOnly: true })
  const stream = spyOn(AccountStreamer.prototype, 'start').mockImplementation(() => {})
  const hub = spyOn(session.hub, 'start').mockImplementation(() => {})
  const stub = spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected request'))
  vi.useFakeTimers()
  return {
    session, stub, store, box,
    close() {
      session.stop()
      vi.useRealTimers()
      stub.mockRestore()
      hub.mockRestore()
      stream.mockRestore()
      store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  }
}

for (const { status, refresh } of [{ status: 400 }, { status: 401 }, { status: 401, refresh: true }]) {
  it(`stops on a refused ${refresh ? 'refresh' : 'login'} (HTTP ${status}) and keeps the broker's message`, async () => {
    const { session, stub, close } = fakeLogin()
    try {
      if (refresh) {
        stub.mockResolvedValueOnce(Response.json({ access_token: 'fake' }))
        stub.mockResolvedValueOnce(Response.json({}, { status: 401 })) // accounts GET forces a fresh token
      }
      stub.mockResolvedValue(Response.json({ error: { message: 'Credentials rejected' } }, { status }))
      await session.start()
      vi.advanceTimersByTime(90_000)
      expect(stub).toHaveBeenCalledTimes(refresh ? 3 : 1)
      expect(String(stub.mock.calls.at(-1)![0])).toEndWith('/oauth/token')
      expect(session.status).toMatchObject({ api: 'error', apiError: 'tastytrade refused the stored login (Credentials rejected). Run `tdsrv login` on the server.' })
    } finally {
      close()
    }
  })
}

it('a refused refresh overrides a partly loaded account list until the login changes', async () => {
  const { session, stub, store, box, close } = fakeLogin()
  let logins = 0
  stub.mockImplementation((async (input, init) => {
    const path = new URL(String(input)).pathname
    if (path === '/oauth/token') {
      logins++
      if (logins === 1 || JSON.parse(String(init?.body)).refresh_token === 'new')
        return Response.json({ access_token: 'fake' })
      return Response.json({ error: { message: 'Credentials rejected' } }, { status: 401 })
    }
    if (path === '/accounts/A2/positions' && logins === 1) return Response.json({}, { status: 401 })
    const items = path === '/customers/me/accounts' ? ['A1', 'A2'].map((n) => ({ account: { 'account-number': n } })) : []
    return Response.json({ data: { items } })
  }) as typeof fetch)
  try {
    await session.start()
    expect(session.status).toMatchObject({ api: 'error', apiError: 'tastytrade refused the stored login (Credentials rejected). Run `tdsrv login` on the server.' })
    expect(session.brokerage?.isReady).toBe(false)
    vi.advanceTimersByTime(90_000)
    expect(logins).toBe(2)

    saveCredentials(store, box, 'sandbox', { clientSecret: 'fake', refreshToken: 'new' })
    await session.restart()
    expect(session.status.api).toBe('connected')
    expect(session.status.apiError).toBeUndefined()
    expect(session.need().accounts).toHaveLength(2)
    expect(logins).toBe(3)
  } finally {
    close()
  }
})

for (const status of [503, 401]) {
  it(`a mid-session token failure (HTTP ${status}) ${status === 503 ? 'recovers on the next read' : 'stops further logins'}`, async () => {
    const { session, stub, close } = fakeLogin()
    try {
      const success = () => {
        stub.mockResolvedValueOnce(Response.json({ access_token: 'fake', expires_in: 900 }))
        stub.mockResolvedValueOnce(Response.json({ data: { items: [] } }))
      }
      success()
      await session.start()
      expect(session.status.api).toBe('connected')
      const api = session.need().api
      vi.advanceTimersByTime(900_000)
      const attempts = status === 503 ? 4 : 1
      for (let i = 0; i < attempts; i++) stub.mockResolvedValueOnce(Response.json({}, { status }))
      const failed = api.accounts().catch((e) => e)
      for (let i = 1; i < attempts; i++) {
        await new Promise<void>((resolve) => setImmediate(resolve)) // let the response schedule the next backoff
        vi.advanceTimersByTime(2_000)
      }
      expect(await failed).toMatchObject({ status })
      expect(stub).toHaveBeenCalledTimes(2 + attempts)
      success()
      if (status === 503) {
        await api.accounts()
        expect(stub).toHaveBeenCalledTimes(8)
        expect(session.status.api).toBe('connected')
        expect(session.status.apiError).toBeUndefined()
      } else {
        await expect(api.accounts()).rejects.toThrow('HTTP 401')
        expect(stub).toHaveBeenCalledTimes(3)
        expect(session.status).toMatchObject({ api: 'error', apiError: 'tastytrade refused the stored login (HTTP 401). Run `tdsrv login` on the server.' })
      }
    } finally {
      close()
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

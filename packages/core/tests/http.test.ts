import { describe, expect, it } from 'vitest'
import { ApiError, HttpTransport } from '../src/api/http'

// Fault injection for the REST transport: a scripted fetch records every call.

type Step = (url: string, init: RequestInit) => Response | Promise<Response>

function transport(steps: Step[]) {
  const calls: { url: string; method: string; redirect?: string; auth?: string }[] = []
  let i = 0
  const fetchImpl = async (url: string, init: RequestInit) => {
    calls.push({ url, method: String(init.method), redirect: init.redirect, auth: (init.headers as Record<string, string>)?.Authorization })
    if (url.endsWith('/oauth/token')) return Response.json({ access_token: `tok${calls.length}`, expires_in: 900 })
    const step = steps[i++]
    if (!step) throw new Error(`unexpected request ${init.method} ${url}`)
    return step(url, init)
  }
  const t = new HttpTransport('sandbox', { clientSecret: 's', refreshToken: 'r' }, () => {}, { fetch: fetchImpl, base: 'https://api.test' })
  const api = () => calls.filter((c) => !c.url.endsWith('/oauth/token'))
  return { t, calls, api }
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

describe('HttpTransport mutations', () => {
  it('does not interpret an order error as a token refusal', async () => {
    const { t } = transport([() => json(400, { error_description: 'Invalid JWT' })])
    await expect(t.request('POST', '/accounts/A/orders', { body: {} })).rejects.toMatchObject({ message: 'HTTP 400', uncertain: false })
    expect(t.loginError).toBeNull()
  })

  it('never retries a POST after a 401 (finding #3)', async () => {
    const { t, api } = transport([() => json(401, { error: { code: 'token_invalid', message: 'expired' } })])
    const err = await t.request('POST', '/accounts/A/orders', { body: {} }).catch((e) => e)
    expect(err).toBeInstanceOf(ApiError)
    expect(err.status).toBe(401)
    expect(err.uncertain).toBe(false)
    expect(api().filter((c) => c.method === 'POST')).toHaveLength(1)
  })

  it('does not follow a 307 on a mutation and reports it as uncertain (finding #3)', async () => {
    const { t, api } = transport([() => new Response(null, { status: 307, headers: { location: 'https://elsewhere.test/orders' } })])
    const err = await t.request('POST', '/accounts/A/orders', { body: { x: 1 } }).catch((e) => e)
    expect(err.code).toBe('redirect')
    expect(err.uncertain).toBe(true)
    expect(api()).toHaveLength(1)
    expect(api()[0].redirect).toBe('manual')
  })

  it('flags a network error while reading the body as uncertain (finding #5)', async () => {
    const broken = () => {
      const body = new ReadableStream({
        start(c) {
          c.error(new Error('connection reset'))
        }
      })
      return new Response(body, { status: 201 })
    }
    const { t, api } = transport([broken])
    const err = await t.request('POST', '/accounts/A/orders', { body: {} }).catch((e) => e)
    expect(err).toBeInstanceOf(ApiError)
    expect(err.uncertain).toBe(true)
    expect(api()).toHaveLength(1)
  })

  it('treats a malformed 2xx body as uncertain instead of returning a string (finding #5)', async () => {
    const { t } = transport([() => new Response('<html>ok</html>', { status: 201 })])
    const err = await t.request('POST', '/accounts/A/orders', { body: {} }).catch((e) => e)
    expect(err.code).toBe('malformed_response')
    expect(err.uncertain).toBe(true)
  })

  it('flags 5xx on a mutation as uncertain, 4xx as definite', async () => {
    const a = transport([() => json(502, { error: { message: 'bad gateway' } })])
    expect((await a.t.request('DELETE', '/accounts/A/orders/1').catch((e) => e)).uncertain).toBe(true)
    const b = transport([() => json(422, { error: { code: 'preflight_check_failure', message: 'no', errors: [{ code: 'x', message: 'nope' }] } })])
    const e = await b.t.request('POST', '/accounts/A/orders', { body: {} }).catch((x) => x)
    expect(e.uncertain).toBe(false)
    expect(e.errors[0].message).toBe('nope')
  })
})

describe('HttpTransport reads', () => {
  it.each([400, 401])('only a %i from the token endpoint means the login was refused', async (status) => {
    const { t } = transport([() => json(status, {}), () => json(status, {})])
    await expect(t.request('GET', '/x')).rejects.toMatchObject({ status })
    expect(t.loginError).toBeNull()
    const refused = new HttpTransport('sandbox', { clientSecret: 's', refreshToken: 'r' }, () => {}, {
      fetch: async () => json(status, {}), base: 'https://api.test'
    })
    await expect(refused.accessToken()).rejects.toMatchObject({ status })
    expect(refused.loginError).toMatchObject({ status })
    // in words, with what to do about it
    expect(refused.loginError).toBeInstanceOf(ApiError)
    expect(refused.loginError!.message).toBe(`tastytrade refused the stored login (HTTP ${status}). Run \`tdsrv login\` on the server.`)
  })


  it.each([
    [400, 'Invalid JWT'],
    [401, 'Token lacks grant ID']
  ] as const)('keeps the token refusal (%i) without retrying or repeating secrets: %s', async (status, reason) => {
    const creds = { clientSecret: 'made-up-client-secret', refreshToken: 'made-up-refresh-token' }
    let calls = 0
    const t = new HttpTransport('sandbox', creds, () => {}, {
      fetch: async () => {
        calls++
        return json(status, { error_code: 'invalid_grant', error_description: `${reason}: ${creds.refreshToken} ${creds.clientSecret}` })
      }
    })
    const message = `${reason}: [refresh token hidden] [client secret hidden]`
    await expect(t.accessToken()).rejects.toMatchObject({ message: `tastytrade refused the stored login (${message}). Run \`tdsrv login\` on the server.`, cause: { message } })
    await expect(t.accessToken()).rejects.toBe(t.loginError)
    expect(calls).toBe(1)
  })

  it('retries a GET once with a fresh token after a 401', async () => {
    const { t, api } = transport([() => json(401, {}), () => json(200, { data: { ok: 1 } })])
    expect(await t.request('GET', '/x')).toEqual({ data: { ok: 1 } })
    expect(api()).toHaveLength(2)
    expect(api()[0].auth).not.toBe(api()[1].auth)
  })

  it.each([
    ['30', 30_000],
    [new Date(Date.now() + 40_000).toUTCString(), 40_000]
  ])('asks no more once a 429 asked for a long wait, and keeps until when (Retry-After: %s)', async (value, ms) => {
    const { t, api } = transport([() => new Response('{}', { status: 429, headers: { 'retry-after': value } })])
    await expect(t.request('GET', '/x')).rejects.toMatchObject({ status: 429 })
    expect(api()).toHaveLength(1)
    expect(Math.abs(t.retryAt - Date.now() - ms)).toBeLessThan(3000)
  })

  it.each([
    ['1', 900],
    ['soon', 0]
  ])('waits a short Retry-After itself (%s)', async (value, least) => {
    const { t } = transport([() => new Response('{}', { status: 429, headers: { 'retry-after': value } }), () => json(200, {})])
    const t0 = Date.now()
    await t.request('GET', '/x')
    expect(Date.now() - t0).toBeGreaterThanOrEqual(least)
  })

  it('retries a malformed GET body', async () => {
    const { t } = transport([() => new Response('garbage', { status: 200 }), () => json(200, { data: {} })])
    expect(await t.request('GET', '/x')).toEqual({ data: {} })
  })

  it('does not follow redirects on GET either', async () => {
    const { t } = transport([() => new Response(null, { status: 302, headers: { location: '/y' } })])
    const err = await t.request('GET', '/x').catch((e) => e)
    expect(err.code).toBe('redirect')
    expect(err.uncertain).toBe(false)
  })
})

describe('mutations never wait on OAuth after the claim (H5)', () => {
  it('a prepared mutation with no fresh token fails as "not sent" without any request', async () => {
    const { t, calls } = transport([])
    const err = await t.request('POST', '/accounts/A/orders', { body: {}, prepared: true }).catch((e) => e)
    expect(err).toBeInstanceOf(ApiError)
    expect(err.code).toBe('token_not_ready')
    expect(err.uncertain).toBe(false)
    expect(calls).toHaveLength(0)
  })

  it('prepareMutation refreshes first; the prepared POST then goes out with no token request in between', async () => {
    const { t, calls } = transport([() => json(201, { data: { order: { id: 1 } } })])
    await t.prepareMutation()
    const before = calls.length
    await t.request('POST', '/accounts/A/orders', { body: {}, prepared: true })
    expect(calls.slice(before).map((c) => c.url)).toEqual(['https://api.test/accounts/A/orders'])
  })
})

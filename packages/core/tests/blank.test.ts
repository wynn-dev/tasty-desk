import { describe, expect, it } from 'vitest'
import { blankSecrets, holdSecret } from '../src/blank'
import { ApiError, HttpTransport } from '../src/api/http'

// Made-up values. The two tokens begin alike, as two tokens with the same header do.
const HEADER = 'eyJhbGciOiJtYWRlLXVwIn0.'
const access = `${HEADER}access-part-0123456789.signature-a`
const refresh = `${HEADER}refresh-part-0123456789.signature-r`
const secret = 'made-up-client-secret-0123456789abcdef'

describe('blankSecrets', () => {
  it('returns text with no secret in it as it is', () => {
    holdSecret('client secret', secret)
    const text = 'Order rejected: margin check failed for 1 F at 1.00'
    expect(blankSecrets(text)).toBe(text)
    expect(blankSecrets('')).toBe('')
  })

  it('replaces each secret by its label, wherever and however often it stands', () => {
    holdSecret('refresh token', refresh)
    holdSecret('access token', access)
    expect(blankSecrets(`Authorization: Bearer ${access} (${access})`)).toBe('Authorization: Bearer [access token hidden] ([access token hidden])')
    expect(blankSecrets(`{"refresh_token":"${refresh}","client_secret":"${secret}"}`)).toBe('{"refresh_token":"[refresh token hidden]","client_secret":"[client secret hidden]"}')
  })

  it('takes all of a token whose beginning another token shares', () => {
    expect(blankSecrets(`a ${access} b ${refresh} c`)).toBe('a [access token hidden] b [refresh token hidden] c')
  })

  it('takes a copy that was cut off, as an error text shortened to a length is', () => {
    const cut = `HTTP 500: echo ${secret}`.slice(0, -10)
    expect(blankSecrets(cut)).toBe('HTTP 500: echo [client secret hidden]')
    expect(blankSecrets(`x ${secret.slice(0, 12)}`)).toBe('x [client secret hidden]')
    expect(blankSecrets(`x ${secret.slice(0, 11)}`)).toBe(`x ${secret.slice(0, 11)}`)
  })

  it('finds a secret as it stands inside JSON text and in a URL', () => {
    const odd = 'made-up "quoted" token/with+signs=='
    holdSecret('quote token', odd)
    expect(blankSecrets(JSON.stringify({ error: `bad token ${odd}` }))).toBe('{"error":"bad token [quote token hidden]"}')
    expect(blankSecrets(`GET /feed?token=${encodeURIComponent(odd)}`)).toBe('GET /feed?token=[quote token hidden]')
  })

  it('ignores values too short to be a token, so ordinary words stay', () => {
    holdSecret('access token', 'fake')
    holdSecret('access token', undefined)
    expect(blankSecrets('a fake order')).toBe('a fake order')
  })

  it('still covers the tokens before the current one, the newest four of a kind', () => {
    const tokens = Array.from({ length: 5 }, (_, i) => `made-up-renewed-token-${i}-0123456789`)
    for (const t of tokens) holdSecret('access token', t)
    expect(blankSecrets(tokens.slice(1).join(' '))).toBe(Array(4).fill('[access token hidden]').join(' '))
  })
})

// What tastytrade says in an error is saved with the order and shown long after:
// the transport takes out what it sent before the error exists.
describe('an error from HttpTransport never holds a secret that was sent', () => {
  const creds = { clientSecret: 'made-up-transport-secret-0123456789', refreshToken: 'made-up-transport-refresh-0123456789' }
  const token = (n: number) => `made-up-transport-access-${n}-0123456789`
  type Answer = (url: string, init: RequestInit, sent: string) => Response | Promise<Response>
  /** `answer` gets what was sent: "Bearer <access token> <refresh token> <client secret>" */
  function transport(answer: Answer, refuseLogin = false) {
    let n = 0
    const refused: ApiError[] = []
    const t = new HttpTransport('sandbox', creds, (e) => refused.push(e), {
      fetch: async (url, init) => {
        if (!url.endsWith('/oauth/token')) return answer(url, init, `${new Headers(init.headers).get('authorization')} ${creds.refreshToken} ${creds.clientSecret}`)
        if (refuseLogin) return Response.json({ error: { code: 'invalid_grant', message: `Grant refused for ${init.body}` }, request: JSON.parse(String(init.body)) }, { status: 401 })
        return Response.json({ access_token: token(++n) })
      }
    })
    return { t, refused }
  }
  const all = [creds.clientSecret, creds.refreshToken, 'made-up-transport-access']
  const left = (e: ApiError) => all.filter((s) => JSON.stringify([e.message, e.code, e.errors, e.body, String(e), e.stack]).includes(s.slice(0, 20)))
  const HIDDEN = 'Bearer [access token hidden] [refresh token hidden] [client secret hidden]'

  it.each([
    ['a read', 'GET', 403, false],
    ['a refused order', 'POST', 422, false],
    ['an order with a server error', 'POST', 500, true],
    ['a cancel', 'DELETE', 422, false]
  ] as const)('in the answer to %s: message, code, each listed error and the body', async (_, method, status, uncertain) => {
    const { t } = transport((_url, _init, sent) =>
      Response.json({ error: { code: `refused ${sent}`, message: `Not allowed: ${sent}`, errors: [{ code: 'margin_check_failed', message: 'Not enough buying power' }, { code: 'echo', message: sent }] }, context: { [sent]: [sent, 7] } }, { status })
    )
    const e: ApiError = await t.request(method, '/accounts/A1/orders', method === 'POST' ? { body: {} } : {}).catch((x) => x)
    expect(e).toBeInstanceOf(ApiError)
    expect(left(e)).toEqual([])
    // everything else is as tastytrade said it
    expect(e).toMatchObject({ status, uncertain, message: `Not allowed: ${HIDDEN}`, code: `refused ${HIDDEN}` })
    expect(e.errors).toEqual([{ code: 'margin_check_failed', message: 'Not enough buying power' }, { code: 'echo', message: HIDDEN }])
    expect(e.body).toEqual({ error: { code: `refused ${HIDDEN}`, message: `Not allowed: ${HIDDEN}`, errors: [{ code: 'margin_check_failed', message: 'Not enough buying power' }, { code: 'echo', message: HIDDEN }] }, context: { [HIDDEN]: [HIDDEN, 7] } })
  })

  it('in an answer that is not JSON, and in a 2xx answer that cannot be read', async () => {
    const page = transport((_url, _init, sent) => new Response(`<html>proxy error for ${sent}</html>`, { status: 502 }))
    const e: ApiError = await page.t.request('POST', '/accounts/A1/orders', { body: {} }).catch((x) => x)
    expect(e).toMatchObject({ status: 502, uncertain: true, message: `HTTP 502: <html>proxy error for ${HIDDEN}</html>`, body: `<html>proxy error for ${HIDDEN}</html>` })
    expect(left(e)).toEqual([])
    const odd = transport((_url, _init, sent) => new Response(`not json ${sent}`, { status: 200 }))
    const m: ApiError = await odd.t.request('POST', '/accounts/A1/orders', { body: {} }).catch((x) => x)
    expect(m).toMatchObject({ code: 'malformed_response', uncertain: true, body: `not json ${HIDDEN}` })
    expect(left(m)).toEqual([])
  })

  it('in a network error, of a request and of the token request', async () => {
    const down = transport((_url, _init, sent) => Promise.reject(new Error(`socket closed while sending ${sent}`)))
    const e: ApiError = await down.t.request('POST', '/accounts/A1/orders', { body: {} }).catch((x) => x)
    expect(e).toMatchObject({ status: 0, code: 'network', uncertain: true, message: `Network error: socket closed while sending ${HIDDEN}` })
    expect(left(e)).toEqual([])
    const t = new HttpTransport('sandbox', creds, () => {}, { fetch: (_url, init) => Promise.reject(new Error(`could not send ${init.body}`)) })
    t.close() // no second try
    const r: ApiError = await t.accessToken().catch((x) => x)
    expect(r.message).toBe('Token refresh failed: could not send {"grant_type":"refresh_token","refresh_token":"[refresh token hidden]","client_secret":"[client secret hidden]"}')
    expect(left(r)).toEqual([])
  })

  it('in a refused login, also as the transport keeps it and reports it', async () => {
    const { t, refused } = transport(() => Response.json({}), true)
    const e: ApiError = await t.request('GET', '/customers/me/accounts').catch((x) => x)
    expect(e).toMatchObject({ status: 401, code: 'invalid_grant' })
    expect(e.message).toContain('[refresh token hidden]')
    expect(e.message).toContain('[client secret hidden]')
    expect(e.body).toMatchObject({ request: { grant_type: 'refresh_token', refresh_token: '[refresh token hidden]', client_secret: '[client secret hidden]' } })
    for (const x of [e, t.loginError!, ...refused]) expect(left(x)).toEqual([])
    expect(refused).toHaveLength(1)
  })

  it('the token of that very request, when newer ones have taken its place since', async () => {
    let out = () => {}
    let go = () => {}
    const asked = new Promise<void>((r) => (out = r))
    const answered = new Promise<void>((r) => (go = r))
    const { t } = transport(async (_url, _init, sent) => {
      out()
      await answered
      return Response.json({ error: { code: 'late', message: `Too late for ${sent}` } }, { status: 409 })
    })
    const pending = t.request('POST', '/accounts/A1/orders', { body: {} }).catch((x) => x)
    await asked
    // other sessions of this process renew theirs meanwhile, and another login is in use
    for (let i = 0; i < 6; i++) {
      holdSecret('access token', `made-up-other-session-${i}-0123456789`)
      holdSecret('client secret', `made-up-other-secret-${i}-0123456789`)
      holdSecret('refresh token', `made-up-other-refresh-${i}-0123456789`)
    }
    expect(blankSecrets(token(1))).toBe(token(1))
    go()
    const e: ApiError = await pending
    expect(e).toMatchObject({ status: 409, code: 'late', message: `Too late for ${HIDDEN}` })
    expect(left(e)).toEqual([])
  })

  it('leaves an error without a secret, and every answer that is not an error, exactly as it came', async () => {
    const said = { error: { code: 'margin_check_failed', message: 'Not enough buying power', errors: [{ code: 'a', message: 'b' }] }, extra: [1, null, { deep: true }] }
    const refusedOrder = transport(() => Response.json(said, { status: 422 }))
    const e: ApiError = await refusedOrder.t.request('POST', '/accounts/A1/orders', { body: {} }).catch((x) => x)
    expect(e).toMatchObject({ status: 422, code: 'margin_check_failed', message: 'Not enough buying power', uncertain: false })
    expect(e.body).toEqual(said)
    const ok = transport((_url, _init, sent) => Response.json({ data: { note: sent } }))
    expect(await ok.t.request('GET', '/accounts/A1/orders/1')).toEqual({ data: { note: `Bearer ${token(1)} ${creds.refreshToken} ${creds.clientSecret}` } })
  })
})

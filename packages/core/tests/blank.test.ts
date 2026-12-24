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

describe('HttpTransport', () => {
  it('holds the login and each access token from the moment it has them, and leaves the error as tastytrade worded it', async () => {
    const creds = { clientSecret: 'made-up-transport-secret-0123456789', refreshToken: 'made-up-transport-refresh-0123456789' }
    let n = 0
    const t = new HttpTransport('sandbox', creds, () => {}, {
      fetch: async (url, init) => {
        if (url.endsWith('/oauth/token')) return Response.json({ access_token: `made-up-transport-access-${++n}-0123456789` })
        return Response.json({ error: { code: 'nope', message: `Not allowed: ${new Headers(init.headers).get('authorization')}` } }, { status: 403 })
      }
    })
    expect(blankSecrets(`${creds.clientSecret} ${creds.refreshToken}`)).toBe('[client secret hidden] [refresh token hidden]')
    const e = await t.request('GET', '/accounts/A1/positions').catch((x) => x)
    expect(e).toBeInstanceOf(ApiError)
    expect(e).toMatchObject({ status: 403, code: 'nope', message: 'Not allowed: Bearer made-up-transport-access-1-0123456789' })
    expect(blankSecrets(e.message)).toBe('Not allowed: Bearer [access token hidden]')
    await t.accessToken(true)
    expect(blankSecrets('made-up-transport-access-2-0123456789 made-up-transport-access-1-0123456789')).toBe('[access token hidden] [access token hidden]')
  })
})

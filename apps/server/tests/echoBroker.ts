// A stand-in for tastytrade that repeats the request in its errors, as a real
// service might: the token request's body (client secret and refresh token)
// and the Authorization header (access token). It answers every request to
// tastytrade's test address inside this process, and refuses any other request
// that would leave this machine.
//
// In a test: `installEchoBroker()`. For a command run as its own process:
// `bun --preload tests/echoBroker.ts src/cli.ts …` with TDSRV_TEST_ECHO_BROKER=1.

const API = 'api.cert.tastyworks.com'

/** A refresh token that starts like this is refused, with the request in the error. */
export const REFUSED = 'made-up-refused-'

export function installEchoBroker() {
  const real = globalThis.fetch
  const broker = {
    /** every access token handed out, oldest first */
    accessTokens: [] as string[],
    quoteToken: 'made-up-quote-token-0123456789abcdef',
    /** where the quote feed is said to be */
    feedUrl: 'ws://127.0.0.1:9',
    /** the account list is refused, with the Authorization header in the error */
    denyAccounts: false,
    restore: () => void (globalThis.fetch = real)
  }
  const refuse = (status: number, message: string) => Response.json({ error: { code: 'refused', message } }, { status })
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    if (url.hostname === '127.0.0.1' || url.hostname === 'localhost') return real(input, init)
    if (url.hostname !== API) throw new Error(`test: no request leaves this machine (${url.host})`)
    if (url.pathname === '/oauth/token') {
      if (process.env.TDSRV_TEST_TOKEN_ERROR) return Response.json(JSON.parse(process.env.TDSRV_TEST_TOKEN_ERROR), { status: 400 })
      const body = String(init?.body)
      if (String(JSON.parse(body).refresh_token).startsWith(REFUSED)) return refuse(401, `Grant refused for request ${body}`)
      broker.accessTokens.push(`made-up-access-token-${broker.accessTokens.length + 1}-0123456789abcdef`)
      return Response.json({ access_token: broker.accessTokens.at(-1), expires_in: 900 })
    }
    if (url.pathname === '/') return new Response('ok', { headers: { date: new Date().toUTCString() } })
    const auth = new Headers(init?.headers).get('authorization')
    if (url.pathname === '/customers/me/accounts') {
      if (broker.denyAccounts) return refuse(401, `Not allowed with Authorization: ${auth}`)
      return Response.json({ data: { items: [{ account: { 'account-number': 'A1' }, 'authority-level': 'owner' }] } })
    }
    if (url.pathname === '/api-quote-tokens') return Response.json({ data: { token: broker.quoteToken, 'dxlink-url': broker.feedUrl, level: 'api' } })
    return Response.json({ data: { items: [] } })
  }) as typeof fetch
  return broker
}

if (process.env.TDSRV_TEST_ECHO_BROKER) installEchoBroker()

import { afterEach, describe, expect, it } from 'bun:test'
import { Brokerage, HttpTransport } from '@tasty-desk/core'
import { device, fixture, limitBuy, type Fixture } from './fakeBroker'

// "408 Request Timeout" is a 4xx, but not a refusal: the order may have been
// taken before the answer timed out. Through the real transport, broker layer
// and engine, on scripted answers.

let f: Fixture
let real: Brokerage
afterEach(() => {
  real?.stop()
  f?.close()
})

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

describe('an order answered with 408', () => {
  it('is unknown, never rejected, for the app that sent it and for every other one, and is not sent again', async () => {
    f = fixture()
    const sends: string[] = []
    const http = new HttpTransport('sandbox', { clientSecret: 'sim', refreshToken: 'sim' }, () => {}, {
      base: 'https://api.test',
      fetch: async (url, init) => {
        const { pathname } = new URL(url)
        if (pathname === '/oauth/token') return json(200, { access_token: 'sim', expires_in: 900 })
        if (init.method !== 'GET') {
          sends.push(`${init.method} ${pathname}`)
          return json(408, { error: { code: 'request_timeout', message: 'Request timed out' } })
        }
        if (pathname === '/customers/me/accounts') return json(200, { data: { items: [{ account: { 'account-number': 'A1' }, 'authority-level': 'owner' }] } })
        return json(200, { data: { items: [] } })
      }
    })
    real = new Brokerage({ env: 'mock', transport: http, streamerUrl: 'ws://127.0.0.1:1/none', onStatus: () => {}, onAccount: () => {} })
    await real.start()
    f.broker.prepare = () => http.prepareMutation()
    f.broker.script = (op) => real.transmit(op)

    const me = device()
    const i = await f.engine.preview(me, { accountNumber: 'A1', order: limitBuy() })
    const target = { intentId: i.id, accountNumber: 'A1' }
    const unknown = { id: i.id, dispatch: 'unknown', outcome: 'unknown', error: 'Outcome unknown (Request timed out). Checking with tastytrade; it will NOT be resent.' }
    expect(await f.engine.submit(me, target)).toMatchObject(unknown)
    expect(f.published.filter((v) => v.id === i.id).at(-1)).toMatchObject(unknown)
    expect(f.published.map((v) => v.outcome)).not.toContain('rejected')

    // pressed again: the same answer, from the record
    expect(await f.engine.submit(me, target)).toMatchObject(unknown)
    expect(sends).toEqual(['POST /accounts/A1/orders'])
  })
})

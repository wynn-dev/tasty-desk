import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { CLOSE, MIN_PROTOCOL_VERSION, PROTOCOL_VERSION, type AuthMsg, type CancelParams, type HelloMsg, type PairMsg, type PreviewParams, type ReadyMsg, type SubmitParams } from '../src/wire'

// L1: an interop fixture generated from the CURRENT types (any change to the
// wire types fails typecheck here, any change of values fails the comparison),
// and the examples in PROTOCOL.md must speak the current protocol version.
// Regenerate with UPDATE_INTEROP=1 after an intended protocol change.

const FIXTURE = join(import.meta.dirname, 'fixtures', 'interop-v2.json')
const DOC = resolve(import.meta.dirname, '../../../apps/server/PROTOCOL.md')

function build() {
  const hello: HelloMsg = { t: 'hello', protocol: PROTOCOL_VERSION, minProtocol: MIN_PROTOCOL_VERSION, server: { id: 'srv_example', name: 'Desk', version: '0.2.0' }, nonce: 'bm9uY2Utbm9uY2Utbm9uY2Utbm9uY2Utbm9uY2U' }
  const client = { name: 'Tasty Desk', version: '0.2.0', platform: 'darwin' }
  const pair: PairMsg = { t: 'pair', protocol: PROTOCOL_VERSION, code: '7KQ2M-9XD4P', publicKey: '<b64url SPKI>', name: "Ada's MacBook", signature: '<b64url>', client }
  const auth: AuthMsg = { t: 'auth', protocol: PROTOCOL_VERSION, deviceId: 'dev_example', signature: '<b64url>', client }
  const ready: ReadyMsg = {
    t: 'ready',
    protocol: PROTOCOL_VERSION,
    paired: false,
    heartbeatMs: 15000,
    device: { id: 'dev_example', name: "Ada's MacBook", permissions: ['read', 'preview'], createdAt: '2026-12-21T00:00:00.000Z', connected: true } as ReadyMsg['device'],
    status: { sessionId: 1, env: 'mock' } as unknown as ReadyMsg['status']
  }
  const preview: PreviewParams = {
    accountNumber: '5WT00001',
    operation: 'place',
    order: { orderType: 'Limit', timeInForce: 'Day', price: 1.23456789, priceEffect: 'Debit', legs: [{ instrumentType: 'Equity', symbol: 'AAPL', quantity: 1, action: 'Buy to Open' }] },
    clientRequestId: '6f1c2a4e-0000-4000-8000-000000000001'
  }
  const submit: SubmitParams = { intentId: 'intent-example', accountNumber: '5WT00001' }
  const cancel: CancelParams = { accountNumber: '5WT00001', orderId: '1000', clientRequestId: '6f1c2a4e-0000-4000-8000-000000000002' }
  return {
    protocol: PROTOCOL_VERSION,
    minProtocol: MIN_PROTOCOL_VERSION,
    handshake: { hello, pair, auth, ready },
    requests: [
      { t: 'req', id: 1, method: 'orders.preview', params: preview },
      { t: 'req', id: 2, method: 'orders.submit', params: submit },
      { t: 'req', id: 3, method: 'orders.prepareCancel', params: cancel },
      { t: 'req', id: 4, method: 'intents.list', params: { unresolved: true } },
      { t: 'req', method: 'candles.sub', params: { symbol: 'AAPL', period: '1h', fromTime: 1766275200000, rth: false, extend: true } }
    ],
    close: CLOSE
  }
}

describe('protocol interop (L1)', () => {
  it('the committed fixture matches what the current types build', () => {
    const now = `${JSON.stringify(build(), null, 2)}\n`
    if (process.env.UPDATE_INTEROP === '1' || !existsSync(FIXTURE)) writeFileSync(FIXTURE, now)
    expect(readFileSync(FIXTURE, 'utf8')).toBe(now)
  })

  it('every handshake example in PROTOCOL.md speaks the current version', () => {
    const doc = readFileSync(DOC, 'utf8')
    const versions = [...doc.matchAll(/"protocol":(\d+)/g)].map((m) => Number(m[1]))
    const mins = [...doc.matchAll(/"minProtocol":(\d+)/g)].map((m) => Number(m[1]))
    expect(versions.length).toBeGreaterThanOrEqual(4)
    expect(new Set(versions)).toEqual(new Set([PROTOCOL_VERSION]))
    expect(new Set(mins)).toEqual(new Set([MIN_PROTOCOL_VERSION]))
    expect(doc).toContain(`wire protocol (v${PROTOCOL_VERSION})`)
  })
})

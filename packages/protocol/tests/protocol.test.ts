import { describe, expect, it } from 'vitest'
import { QF_ASK, QF_BID, QF_TS, applyQuoteMask, encodeQuote } from '@tasty-desk/core/quoteCodec'
import type { OrderIntent, Quote } from '@tasty-desk/core/types'
import {
  challengePayload,
  decodeFrame,
  derToRaw,
  encodeQuoteFrame,
  formatFingerprint,
  formatPairingLink,
  fromBase64Url,
  generateDeviceKey,
  isPairingCodeShape,
  isValidPublicKey,
  newPairingCode,
  normalizePairingCode,
  normalizeServerUrl,
  parsePairingLink,
  rawToDer,
  sameFingerprint,
  softwareSigner,
  toBase64Url,
  verifyDeviceSignature,
  wsUrl
} from '../src/index'

describe('binary quote frames', () => {
  it('round-trips a batch with defs and reset', () => {
    const buf = new Float64Array(64)
    let i = encodeQuote(buf, 0, 3, QF_BID | QF_ASK | QF_TS, { bid: 1.25, ask: 1.5 })
    i = encodeQuote(buf, i, 7, QF_BID, { bid: 99.75 })
    const frame = encodeQuoteFrame({ reset: true, defs: [[3, 'SPY'], [7, '.SPY261218C700']], ts: 1234.5, data: buf.slice(0, i) })
    const out = decodeFrame(frame)
    expect(out?.kind).toBe('quotes')
    const b = out!.batch
    expect(b.reset).toBe(true)
    expect(b.ts).toBe(1234.5)
    expect(b.defs).toEqual([[3, 'SPY'], [7, '.SPY261218C700']])
    const q: Quote = {}
    let j = 2
    j = applyQuoteMask(q, b.data, j, b.data[1], b.ts)
    expect(q).toEqual({ bid: 1.25, ask: 1.5, ts: 1234.5 })
    expect(b.data[j]).toBe(7)
  })

  it('handles no defs, unaligned input and unknown kinds', () => {
    const frame = encodeQuoteFrame({ ts: 1, data: new Float64Array([0, QF_BID, 5]) })
    expect(frame.byteLength).toBe(16 + 24)
    const shifted = new Uint8Array(frame.byteLength + 3)
    shifted.set(frame, 3)
    const b = decodeFrame(shifted.subarray(3))!.batch
    expect(b.defs).toBeUndefined()
    expect([...b.data]).toEqual([0, QF_BID, 5])
    const unknown = frame.slice()
    unknown[0] = 9
    expect(decodeFrame(unknown)).toBeNull()
    expect(() => decodeFrame(new Uint8Array(4))).toThrow()
  })
})

describe('base64url', () => {
  it('round-trips every length', () => {
    for (let n = 0; n < 40; n++) {
      const bytes = crypto.getRandomValues(new Uint8Array(n))
      const s = toBase64Url(bytes)
      expect(s).toMatch(/^[A-Za-z0-9_-]*$/)
      expect(s).toBe(Buffer.from(bytes).toString('base64url'))
      expect([...fromBase64Url(s)]).toEqual([...bytes])
    }
    expect(() => fromBase64Url('a')).toThrow()
    expect(() => fromBase64Url('ab$d')).toThrow()
  })
})

describe('device keys and challenge signatures', () => {
  it('signs and verifies, bound to every field of the payload', async () => {
    const key = await generateDeviceKey()
    expect(await isValidPublicKey(key.publicKey)).toBe(true)
    const signer = await softwareSigner(key.privateKeyPkcs8, key.publicKey)
    const base = { purpose: 'auth' as const, serverId: 'srv1', nonce: 'n0nce', subject: 'dev1', tlsFingerprint: 'AA:BB' }
    const sig = await signer.sign(challengePayload(base))
    expect(sig.length).toBe(64)
    expect(await verifyDeviceSignature(key.publicKey, challengePayload(base), sig)).toBe(true)
    for (const patch of [{ purpose: 'pair' as const }, { serverId: 'srv2' }, { nonce: 'other' }, { subject: 'dev2' }, { tlsFingerprint: 'AA:BC' }])
      expect(await verifyDeviceSignature(key.publicKey, challengePayload({ ...base, ...patch }), sig)).toBe(false)
    // DER-encoded signatures (Secure Enclave style) verify too.
    const der = rawToDer(sig)
    expect(der[0]).toBe(0x30)
    expect([...derToRaw(der)!]).toEqual([...sig])
    expect(await verifyDeviceSignature(key.publicKey, challengePayload(base), der)).toBe(true)
    // Another key does not.
    const other = await generateDeviceKey()
    expect(await verifyDeviceSignature(other.publicKey, challengePayload(base), sig)).toBe(false)
    expect(await verifyDeviceSignature('garbage', challengePayload(base), sig)).toBe(false)
    expect(await isValidPublicKey('AAAA')).toBe(false)
  })

  it('compares fingerprints in any format', () => {
    const hex = 'ab'.repeat(32)
    expect(sameFingerprint(hex, formatFingerprint(hex))).toBe(true)
    expect(formatFingerprint(hex).startsWith('AB:AB:')).toBe(true)
    expect(sameFingerprint(hex, 'ab'.repeat(31) + 'ac')).toBe(false)
    expect(sameFingerprint('', '')).toBe(false)
  })
})

describe('pairing codes and links', () => {
  it('makes readable codes and normalizes look-alikes', () => {
    const c = newPairingCode()
    expect(c).toMatch(/^[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}$/)
    expect(isPairingCodeShape(c)).toBe(true)
    expect(isPairingCodeShape(c.toLowerCase().replace('-', ' '))).toBe(true)
    expect(normalizePairingCode('o1il-0')).toBe('01110')
    expect(isPairingCodeShape('ABC')).toBe(false)
  })

  it('formats and parses links, rejecting bad ones', () => {
    const fp = 'cd'.repeat(32)
    const link = formatPairingLink({ url: 'https://desk.example.com:7420', code: '7KQ2M-9XD4P', fingerprint: formatFingerprint(fp), name: 'Home' })
    expect(link.startsWith('tastydesk://pair?')).toBe(true)
    expect(parsePairingLink(link)).toEqual({ url: 'https://desk.example.com:7420', code: '7KQ2M-9XD4P', fingerprint: fp, name: 'Home' })
    expect(() => parsePairingLink('https://example.com')).toThrow(/pairing link/)
    expect(() => parsePairingLink('tastydesk://pair?url=ftp://x&code=7KQ2M-9XD4P')).toThrow(/server URL/)
    expect(() => parsePairingLink('tastydesk://pair?url=https://x&code=nope')).toThrow(/code/)
    expect(() => parsePairingLink('tastydesk://pair?url=https://x&code=7KQ2M-9XD4P&fp=abc')).toThrow(/fingerprint/)
  })

  it('normalizes server URLs and derives the websocket URL', () => {
    expect(normalizeServerUrl('desk.example.com')).toBe('https://desk.example.com')
    expect(normalizeServerUrl('http://100.64.1.2:7420/')).toBe('http://100.64.1.2:7420')
    expect(wsUrl('https://desk.example.com/tasty', '/v1/ws')).toBe('wss://desk.example.com/tasty/v1/ws')
    expect(wsUrl('http://127.0.0.1:7420', '/v1/ws')).toBe('ws://127.0.0.1:7420/v1/ws')
    expect(() => normalizeServerUrl('ftp://x')).toThrow()
  })
})

describe('trade confirmation payloads', () => {
  it('serializes canonically: sorted keys, no undefined, arrays kept in order', async () => {
    const { canonicalJson } = await import('../src/index')
    expect(canonicalJson({ b: 1, a: { d: [3, 1, { z: true, y: null }], c: undefined }, e: 'x' })).toBe('{"a":{"d":[3,1,{"y":null,"z":true}]},"b":1,"e":"x"}')
    expect(canonicalJson({ b: 2, a: 1 })).toBe(canonicalJson({ a: 1, b: 2 }))
    expect(canonicalJson([undefined, Number.NaN, 1.5])).toBe('[null,null,1.5]')
  })

  it('signs everything but the confirmation itself, and what the action is about', async () => {
    const { tradeConfirmPayload } = await import('../src/index')
    const base = { serverId: 's', connectionNonce: 'n', deviceId: 'dev_1', method: 'orders.submit', requestNonce: 'r'.repeat(24) }
    const content = { accountNumber: 'A1', request: { price: '1.0', legs: [] } }
    const text = (p: { params: Record<string, unknown>; content: Record<string, unknown> }) => new TextDecoder().decode(tradeConfirmPayload({ ...base, ...p }))
    const a = text({ params: { intentId: 'i1', accountNumber: 'A1' }, content })
    expect(text({ params: { confirm: { nonce: 'x', signature: 'y' }, accountNumber: 'A1', intentId: 'i1' }, content })).toBe(a)
    expect(a.split('\n')).toEqual([
      'tasty-desk/2',
      'trade',
      's',
      'n',
      'dev_1',
      'orders.submit',
      'r'.repeat(24),
      '',
      '{"accountNumber":"A1","intentId":"i1"}',
      '{"accountNumber":"A1","request":{"legs":[],"price":"1.0"}}'
    ])
    // the same id with another account or another order is another payload
    expect(text({ params: { intentId: 'i1', accountNumber: 'A1' }, content: { ...content, accountNumber: 'A2' } })).not.toBe(a)
    expect(text({ params: { intentId: 'i1', accountNumber: 'A1' }, content: { ...content, request: { price: '1.1', legs: [] } } })).not.toBe(a)
  })

  // Both sides build the content with the same functions, so dropping a field
  // from one would go unnoticed everywhere else.
  it('names the account and the exact order in what each action signs', async () => {
    const { approvalContent, cancelContent, intentContent } = await import('../src/index')
    const intent = {
      id: 'i1',
      env: 'mock',
      accountNumber: 'A1',
      operation: 'replace',
      targetOrderId: '7',
      targetComplexOrderId: 'c7',
      externalIdentifier: 'td-i1',
      request: { price: '1.0' },
      outcome: 'reviewed',
      updatedAt: 5
    } as unknown as OrderIntent
    expect(intentContent(intent)).toEqual({ env: 'mock', accountNumber: 'A1', operation: 'replace', targetOrderId: '7', targetComplexOrderId: 'c7', externalIdentifier: 'td-i1', request: { price: '1.0' } })
    expect(cancelContent('mock', { accountNumber: 'A1', orderId: '7', clientRequestId: 'r' })).toEqual({ env: 'mock', accountNumber: 'A1', operation: 'cancel', targetOrderId: '7', targetComplexOrderId: undefined })
    const { expiresAt: _, ...shown } = {
      id: 'a1',
      title: 'Agent order',
      lines: ['Buy 1 AAPL'],
      env: 'SIMULATOR',
      expiresAt: 9,
      intentId: 'i1',
      accountNumber: 'A1',
      operation: 'place' as const,
      targetOrderId: undefined,
      targetComplexOrderId: undefined,
      request: { price: '1.0' }
    }
    expect(approvalContent({ ...shown, expiresAt: 9 })).toEqual(shown)
  })
})

import { afterAll, describe, expect, it } from 'bun:test'
import { chmodSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SecretBox, createMasterKey, loadMasterKey } from '../src/secrets'

const dir = mkdtempSync(join(tmpdir(), 'tdsrv-secrets-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

describe('secret box', () => {
  const box = SecretBox.fromKey(crypto.getRandomValues(new Uint8Array(32)))

  it('round-trips and never stores plaintext', () => {
    const ct = box.encrypt('creds', 'refresh-token-value')
    expect(ct.startsWith('v1:')).toBe(true)
    expect(ct).not.toContain('refresh-token-value')
    expect(box.decrypt('creds', ct)).toBe('refresh-token-value')
    expect(box.encrypt('creds', 'x')).not.toBe(box.encrypt('creds', 'x')) // fresh IV each time
  })

  it('detects tampering, wrong slot and wrong key', () => {
    const ct = box.encrypt('creds', 'secret')
    const raw = Buffer.from(ct.slice(3), 'base64')
    raw[raw.length - 1] ^= 1
    expect(() => box.decrypt('creds', `v1:${raw.toString('base64')}`)).toThrow()
    expect(() => box.decrypt('other', ct)).toThrow()
    expect(() => SecretBox.fromKey(crypto.getRandomValues(new Uint8Array(32))).decrypt('creds', ct)).toThrow()
    expect(() => box.decrypt('creds', 'v0:abc')).toThrow(/format/)
  })
})

describe('master key', () => {
  it('is created 0600 and refused when others can read it', () => {
    const p = createMasterKey(dir)
    expect(statSync(p).mode & 0o777).toBe(0o600)
    expect(loadMasterKey(dir).source).toBe(p)
    chmodSync(p, 0o644)
    expect(() => loadMasterKey(dir)).toThrow(/readable by other users/)
    chmodSync(p, 0o600)
  })

  it('prefers TDSRV_MASTER_KEY and validates its length', () => {
    const prev = process.env.TDSRV_MASTER_KEY
    try {
      process.env.TDSRV_MASTER_KEY = Buffer.alloc(32, 7).toString('base64')
      expect(loadMasterKey(join(dir, 'nowhere')).source).toBe('TDSRV_MASTER_KEY')
      process.env.TDSRV_MASTER_KEY = 'ab'.repeat(32)
      expect(loadMasterKey(join(dir, 'nowhere')).source).toBe('TDSRV_MASTER_KEY')
      process.env.TDSRV_MASTER_KEY = 'short'
      expect(() => loadMasterKey(dir)).toThrow(/32 bytes/)
    } finally {
      if (prev === undefined) delete process.env.TDSRV_MASTER_KEY
      else process.env.TDSRV_MASTER_KEY = prev
    }
  })

  it('reads TDSRV_MASTER_KEY_FILE', () => {
    const f = join(dir, 'k')
    writeFileSync(f, Buffer.alloc(32, 1).toString('base64'), { mode: 0o600 })
    process.env.TDSRV_MASTER_KEY_FILE = f
    try {
      expect(loadMasterKey(join(dir, 'nowhere')).source).toBe(f)
    } finally {
      delete process.env.TDSRV_MASTER_KEY_FILE
    }
  })
})

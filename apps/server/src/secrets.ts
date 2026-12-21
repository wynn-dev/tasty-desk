import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { writeSecretFile } from './config'
import { MASTER_KEY_FILE } from './paths'

// Secrets at rest (tastytrade client secret + refresh token, MCP token) are
// encrypted with AES-256-GCM under a 32-byte master key. The key comes from,
// in order:
//   1. TDSRV_MASTER_KEY        base64 or hex, 32 bytes (containers, systemd credentials)
//   2. TDSRV_MASTER_KEY_FILE   path to a file holding the key
//   3. <config dir>/master.key created by `tdsrv init` with mode 0600
// We do not use an OS keyring by default: a headless server started by
// systemd or launchd at boot usually has no unlocked keyring to ask. Keep the
// key file out of backups of the data directory (it lives in the config
// directory for that reason).

export class SecretBox {
  private constructor(private key: Buffer) {}

  static fromKey(key: Uint8Array) {
    if (key.length !== 32) throw new Error('master key must be 32 bytes')
    return new SecretBox(Buffer.from(key))
  }

  /** `name` is bound as associated data, so a ciphertext cannot be moved to another slot. */
  encrypt(name: string, plaintext: string): string {
    const iv = randomBytes(12)
    const c = createCipheriv('aes-256-gcm', this.key, iv)
    c.setAAD(Buffer.from(name))
    const ct = Buffer.concat([c.update(plaintext, 'utf8'), c.final()])
    return `v1:${Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64')}`
  }

  decrypt(name: string, blob: string): string {
    if (!blob.startsWith('v1:')) throw new Error('unknown secret format')
    const raw = Buffer.from(blob.slice(3), 'base64')
    if (raw.length < 28) throw new Error('secret is truncated')
    const d = createDecipheriv('aes-256-gcm', this.key, raw.subarray(0, 12))
    d.setAAD(Buffer.from(name))
    d.setAuthTag(raw.subarray(12, 28))
    return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8')
  }
}

function parseKey(text: string): Buffer {
  const t = text.trim()
  const buf = /^[0-9a-fA-F]{64}$/.test(t) ? Buffer.from(t, 'hex') : Buffer.from(t, 'base64')
  if (buf.length !== 32) throw new Error('master key must decode to 32 bytes (base64 or hex)')
  return buf
}

/** Refuse key files other users can read, like ssh does. */
export function checkOwnerOnly(path: string): string | null {
  if (process.platform === 'win32') return null
  const mode = statSync(path).mode & 0o777
  if (mode & 0o077) return `${path} is readable by other users (mode ${mode.toString(8)}). Run: chmod 600 ${JSON.stringify(path)}`
  return null
}

export function masterKeyPath(configDir: string) {
  return join(configDir, MASTER_KEY_FILE)
}

export function createMasterKey(configDir: string): string {
  const p = masterKeyPath(configDir)
  if (existsSync(p)) return p
  writeSecretFile(p, `${randomBytes(32).toString('base64')}\n`)
  return p
}

export function loadMasterKey(configDir: string): { box: SecretBox; source: string } {
  if (process.env.TDSRV_MASTER_KEY) return { box: SecretBox.fromKey(parseKey(process.env.TDSRV_MASTER_KEY)), source: 'TDSRV_MASTER_KEY' }
  const p = process.env.TDSRV_MASTER_KEY_FILE || masterKeyPath(configDir)
  if (!existsSync(p)) throw new Error(`Master key not found at ${p}. Run: tdsrv init`)
  const bad = checkOwnerOnly(p)
  if (bad) throw new Error(bad)
  return { box: SecretBox.fromKey(parseKey(readFileSync(p, 'utf8'))), source: p }
}

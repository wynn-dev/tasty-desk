// Device keys and biometrics.
//
// iOS: both keys live in the Secure Enclave (native/DeskKeys). The device key
// signs connection challenges without a prompt; the trade key is bound to the
// current Face ID / Touch ID enrolment and signs every order action, so each
// one shows the system biometric prompt. The server enforces the trade key
// (PROTOCOL.md §2a): a bug or an attacker in this JavaScript cannot trade
// without the owner's face or finger.
//
// Other targets (web dev, headless tests) use a software device key and have
// no trade key, so they cannot place orders on a server that requires one.
import { generateDeviceKey, softwareSigner, toBase64Url, fromBase64Url, type DeviceSigner, type TradeConfirmer } from '@tasty-desk/protocol'
import { One } from 'one'
import { TEST_HOOKS } from './hooks'
import { DeskKeys } from './keys'
import { readJson, writeJson } from './persist'

export const DEVICE_TAG = 'device.v1'
export const TRADE_TAG = 'trade.v1'

export interface DeviceKey extends DeviceSigner {
  secureEnclave: boolean
}

export async function deviceKey(): Promise<DeviceKey> {
  if (DeskKeys) {
    const keys = DeskKeys
    const info = await keys.ensureKey(DEVICE_TAG, false)
    return { publicKey: info.publicKey, secureEnclave: info.secureEnclave, sign: (data) => keys.sign(DEVICE_TAG, data, 'Connect to Tasty Desk') }
  }
  // Software key for web development only (never used on iOS).
  let saved = readJson<{ pkcs8: string; publicKey: string }>('td.dev.softkey')
  if (!saved) {
    const k = await generateDeviceKey()
    saved = { pkcs8: toBase64Url(k.privateKeyPkcs8), publicKey: k.publicKey }
    writeJson('td.dev.softkey', saved)
  }
  const signer = await softwareSigner(fromBase64Url(saved.pkcs8), saved.publicKey)
  return { ...signer, secureEnclave: false }
}

export async function forgetDeviceKeys() {
  if (DeskKeys) {
    await DeskKeys.deleteKey(DEVICE_TAG)
    await DeskKeys.deleteKey(TRADE_TAG)
  }
  writeJson('td.dev.softkey', undefined)
}

export function hasTradeHardware(): boolean {
  return !!DeskKeys
}

/** Public half of the trade key, creating it (no prompt) if needed. */
export async function tradePublicKey(): Promise<{ publicKey: string; secureEnclave: boolean }> {
  if (!DeskKeys) throw new Error('Trading from this device needs the iPhone app (Secure Enclave)')
  // Test builds use a key without the biometric policy so the simulator can sign unattended.
  return DeskKeys.ensureKey(TRADE_TAG, !TEST_HOOKS)
}

export async function dropTradeKey() {
  if (DeskKeys) await DeskKeys.deleteKey(TRADE_TAG)
}

// ------------------------------------------------------------------ biometrics

export interface Biometry {
  available: boolean
  /** 'Face ID', 'Touch ID', 'Optic ID' or 'biometrics' */
  name: string
}

export function biometry(): Biometry {
  if (TEST_HOOKS && testBiometry()) return { available: true, name: 'Face ID' }
  try {
    const s = One.LocalAuthentication.canEvaluatePolicy()
    const name = s.biometryType === 'faceID' ? 'Face ID' : s.biometryType === 'touchID' ? 'Touch ID' : s.biometryType === 'opticID' ? 'Optic ID' : 'biometrics'
    return { available: s.available, name }
  } catch {
    return { available: false, name: 'biometrics' }
  }
}

function testBiometry(): 'pass' | 'fail' | null {
  const v = One.Storage.getItem('td.test.biometry')
  return v === 'pass' || v === 'fail' ? v : null
}

export type UnlockResult = 'ok' | 'cancelled' | 'unavailable' | 'failed'

/** Unlock the app with Face ID / Touch ID. */
export async function authenticate(reason: string): Promise<UnlockResult> {
  if (TEST_HOOKS) {
    const t = testBiometry()
    if (t) return t === 'pass' ? 'ok' : 'cancelled'
  }
  const b = biometry()
  if (!b.available) return 'unavailable'
  try {
    return (await One.LocalAuthentication.evaluatePolicy(reason)) ? 'ok' : 'cancelled'
  } catch (e) {
    const code = (e as { code?: string }).code
    return code === 'E_LOCAL_AUTH_NOT_ENROLLED' || code === 'E_LOCAL_AUTH_PASSCODE_NOT_SET' ? 'unavailable' : 'failed'
  }
}

export class ConfirmCancelled extends Error {
  constructor() {
    super('Cancelled. Nothing was sent.')
  }
}

/** Sign an order action with the trade key: shows Face ID / Touch ID with `summary`. */
export const confirmTrade: TradeConfirmer = async (payload, summary) => {
  if (!DeskKeys) throw new Error('Trading from this device needs the iPhone app')
  if (TEST_HOOKS && testBiometry() === 'fail') throw new ConfirmCancelled()
  try {
    return await DeskKeys.sign(TRADE_TAG, payload, summary)
  } catch (e) {
    if (/cancel/i.test(String((e as Error).message ?? e))) throw new ConfirmCancelled()
    throw e
  }
}

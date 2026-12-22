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
import { readJson, stored, writeJson } from './persist'

// A test build's trade key signs without Face ID, so it is another key: a
// normal build installed over a test build must not find it.
const own = TEST_HOOKS ? 'test.' : ''
const DEVICE_TAG = `${own}device.v1`
const TRADE_TAG = `${own}trade.v1`
/** What this build accepts as its trade key: one that asks for Face ID / Touch ID, except in test builds. */
const ASKS = !TEST_HOOKS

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
  return DeskKeys.ensureKey(TRADE_TAG, ASKS)
}

/** The trade key on this phone, if it has one this build accepts. Never prompts. */
export async function localTradeKey(): Promise<{ publicKey: string; secureEnclave: boolean } | null> {
  return DeskKeys ? DeskKeys.publicKey(TRADE_TAG, ASKS).catch(() => null) : null
}

export async function dropTradeKey() {
  if (DeskKeys) await DeskKeys.deleteKey(TRADE_TAG)
}

// ------------------------------------------------------------------ biometrics

export interface Biometry {
  available: boolean
  /**
   * ready; lockedOut (too many failed attempts, until the phone is unlocked
   * with its passcode); off (turned off for this app in iPhone Settings, or no
   * hardware); none (nothing enrolled, or no passcode)
   */
  state: 'ready' | 'lockedOut' | 'off' | 'none'
  /** 'Face ID', 'Touch ID', 'Optic ID' or 'biometrics' */
  name: string
}

/** LAError codes. */
const BIOMETRY_NOT_AVAILABLE = -6
const BIOMETRY_LOCKOUT = -8

export function biometry(): Biometry {
  const t = testBiometry()
  if (t) return { available: t !== 'lockout', state: t === 'lockout' ? 'lockedOut' : 'ready', name: 'Face ID' }
  try {
    const s = One.LocalAuthentication.canEvaluatePolicy()
    const name = s.biometryType === 'faceID' ? 'Face ID' : s.biometryType === 'touchID' ? 'Touch ID' : s.biometryType === 'opticID' ? 'Optic ID' : 'biometrics'
    const state = s.available ? 'ready' : s.errorCode === BIOMETRY_LOCKOUT ? 'lockedOut' : s.errorCode === BIOMETRY_NOT_AVAILABLE ? 'off' : 'none'
    return { available: s.available, state, name }
  } catch {
    return { available: false, state: 'none', name: 'biometrics' }
  }
}

/**
 * Test builds: what the next prompts answer. "fail" cancels, "wrong" does not
 * recognize the face, "lockout" is too many attempts. A list ("fail,wrong,pass")
 * answers one unlock after the other; the last one stays.
 */
type TestAnswer = 'pass' | 'fail' | 'wrong' | 'lockout'
const TEST_ANSWERS: readonly string[] = ['pass', 'fail', 'wrong', 'lockout']

// Every use stands behind TEST_HOOKS itself: only then does a release build leave the stub out (release-ios.sh checks).
const testAnswers = () => (One.Storage.getItem(stored('td.test.biometry')) ?? '').split(',').filter((x) => TEST_ANSWERS.includes(x)) as TestAnswer[]
const testBiometry = (): TestAnswer | undefined => (TEST_HOOKS ? testAnswers()[0] : undefined)

/** Matched, not matched, or why nothing could be asked. */
export type UnlockResult = 'ok' | 'cancelled' | 'failed' | Exclude<Biometry['state'], 'ready'>

/** Unlock the app with Face ID / Touch ID. */
export async function authenticate(reason: string): Promise<UnlockResult> {
  if (TEST_HOOKS) {
    const [t, ...next] = testAnswers()
    if (next.length) One.Storage.setItem(stored('td.test.biometry'), next.join(','))
    if (t) return t === 'pass' ? 'ok' : t === 'fail' ? 'cancelled' : t === 'wrong' ? 'failed' : 'lockedOut'
  }
  const before = biometry().state
  if (before !== 'ready') return before
  try {
    return (await One.LocalAuthentication.evaluatePolicy(reason)) ? 'ok' : 'cancelled'
  } catch {
    // the prompt itself may be what found out: too many attempts, turned off, nothing enrolled
    const now = biometry().state
    return now === 'ready' ? 'failed' : now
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
  if (testBiometry() === 'fail') throw new ConfirmCancelled()
  try {
    return await DeskKeys.sign(TRADE_TAG, payload, summary)
  } catch (e) {
    if (/cancel/i.test(String((e as Error).message ?? e))) throw new ConfirmCancelled()
    throw e
  }
}

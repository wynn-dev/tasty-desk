import { beforeEach, describe, expect, it, vi } from 'vitest'

// One phone: what the keychain and the app's storage keep when one build is
// installed over another (both have the same bundle id).
const phone = vi.hoisted(() => ({ keys: new Map<string, { publicKey: string; biometric: boolean }>(), made: 0, storage: new Map<string, string>() }))

vi.mock('one', () => ({
  One: {
    Storage: {
      getItem: (k: string) => phone.storage.get(k) ?? null,
      setItem: (k: string, v: string) => void phone.storage.set(k, v),
      removeItem: (k: string) => void phone.storage.delete(k)
    }
  }
}))
// native/DeskKeys/DeskKeys.swift: asked for a biometric key, one that signs without a prompt does not count
vi.mock('../lib/keys', () => {
  const publicKey = async (tag: string, biometric: boolean) => {
    const k = phone.keys.get(tag)
    return k && (k.biometric || !biometric) ? { publicKey: k.publicKey, secureEnclave: true } : null
  }
  const ensureKey = async (tag: string, biometric: boolean) => {
    if (!(await publicKey(tag, biometric))) phone.keys.set(tag, { publicKey: `key ${++phone.made}`, biometric })
    return { publicKey: phone.keys.get(tag)!.publicKey, secureEnclave: true }
  }
  return { DeskKeys: { publicKey, ensureKey, deleteKey: async (tag: string) => phone.keys.delete(tag) } }
})

/** The app as built with or without TD_TEST_HOOKS=1, started on this phone. */
async function install(testHooks: boolean) {
  vi.resetModules()
  vi.stubGlobal('__TD_TEST_HOOKS__', testHooks)
  return { ...(await import('../lib/device')), ...(await import('../lib/persist')) }
}

describe('a normal build installed over a test build', () => {
  beforeEach(() => {
    phone.keys.clear()
    phone.storage.clear()
  })

  it('finds neither its keys nor its pairing', async () => {
    const test = await install(true)
    const testDevice = await test.deviceKey()
    const testTrade = await test.tradePublicKey()
    test.writeJson('td.pairing', { url: 'ws://simulator' })
    expect((await test.localTradeKey())?.publicKey).toBe(testTrade.publicKey)
    expect(test.readJson('td.pairing')).toEqual({ url: 'ws://simulator' })

    const app = await install(false)
    expect(await app.localTradeKey()).toBeNull()
    expect(app.readJson('td.pairing')).toBeUndefined()
    expect((await app.deviceKey()).publicKey).not.toBe(testDevice.publicKey)
    expect((await app.tradePublicKey()).publicKey).not.toBe(testTrade.publicKey)
    expect([...phone.keys.values()].filter((k) => k.biometric)).toHaveLength(1)
  })

  it('takes a trade key that signs without Face ID for no key, and replaces it at setup', async () => {
    const app = await install(false)
    const { publicKey } = await app.tradePublicKey()
    // as test builds made it before they had a tag of their own
    const [tag] = [...phone.keys].find(([, k]) => k.publicKey === publicKey)!
    phone.keys.set(tag, { publicKey, biometric: false })
    expect(await app.localTradeKey()).toBeNull()
    const again = await app.tradePublicKey()
    expect(again.publicKey).not.toBe(publicKey)
    expect(phone.keys.get(tag)).toEqual({ publicKey: again.publicKey, biometric: true })
  })
})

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
vi.mock('../lib/lockWindow', () => ({ LockWindow: { update: async () => {}, cameBack: async () => {}, onUnlock: () => () => {}, onUse: () => () => {} } }))
vi.mock('../lib/quotes', () => ({ getQuote: () => undefined, isFresh: () => false, applyBatch: () => {}, markAllStale: () => {}, seedQuotes: () => {}, snapshotQuotes: () => ({}) }))
// The server's side of pairing (apps/server/src/auth.ts): a key is registered once, and a revoked device's stays known.
const server = vi.hoisted(() => ({ devices: [] as { id: string; key: string; permissions: string[]; revoked?: boolean }[], permissions: ['read', 'preview'] }))
vi.mock('@tasty-desk/protocol', async (real) => ({
  ...(await real<object>()),
  TastyDeskClient: class {
    state = 'idle'
    features = []
    server = { id: 'desk', name: 'Desk' }
    constructor(private opts: { signer: { publicKey: string }; deviceId?: string }) {}
    on() {}
    close() {}
    connect() {
      const d = server.devices.find((d) => d.id === this.opts.deviceId && d.key === this.opts.signer.publicKey)
      this.state = d && !d.revoked ? 'ready' : 'refused'
    }
    async pair(code: string) {
      if (code !== 'ABCDEFGHJK') throw new Error('Wrong or expired pairing code')
      const key = this.opts.signer.publicKey
      if (server.devices.some((d) => d.key === key)) throw new Error('This key is already registered')
      const device = { id: `device ${server.devices.length + 1}`, key, permissions: server.permissions }
      server.devices.push(device)
      this.state = 'ready'
      return device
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
  return { DeskKeys: { publicKey, ensureKey, deleteKey: async (tag: string) => phone.keys.delete(tag), processStartMs: async () => 0 } }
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

describe('pairing with a server that knows this phone', () => {
  const launch = async () => {
    await install(false)
    const app = { ...(await import('../lib/conn')), ...(await import('../lib/device')) }
    await app.start()
    return app
  }
  const link = { url: 'http://192.168.1.2:7420', code: 'ABCDE-FGHJK', name: 'iPhone' }

  /** A phone that was paired to trade, with its trade key. */
  async function paired() {
    server.permissions = ['read', 'preview', 'trade', 'modify']
    const app = await launch()
    await app.pair(link)
    await app.tradePublicKey()
    server.permissions = ['read', 'preview']
    return app
  }
  beforeEach(() => {
    phone.keys.clear()
    phone.storage.clear()
    server.devices = []
  })

  it('reinstalled: pairs as a new device with new keys and only the new code’s permissions', async () => {
    const before = await paired()
    const trade = (await before.localTradeKey())!.publicKey
    phone.storage.clear() // deleting the app takes its data and leaves its keys
    const app = await launch()
    await app.pair(link)
    expect(app.conn.get().pairing?.deviceId).toBe('device 2')
    expect(server.devices[1]!.permissions).toEqual(['read', 'preview'])
    expect(server.devices[1]!.key).not.toBe(server.devices[0]!.key)
    expect(await app.localTradeKey()).toBeNull()
    expect((await app.tradePublicKey()).publicKey).not.toBe(trade)
  })

  it('revoked: pairs as a new device after unpairing, and after a reinstall', async () => {
    let app = await paired()
    server.devices[0]!.revoked = true
    await app.unpair()
    await app.pair(link)
    expect(app.conn.get().pairing?.deviceId).toBe('device 2')
    server.devices[1]!.revoked = true
    phone.storage.clear()
    app = await launch()
    await app.pair(link)
    expect(app.conn.get().pairing?.deviceId).toBe('device 3')
  })

  it('updated: stays paired with the same keys', async () => {
    await paired()
    const keys = new Map(phone.keys)
    const app = await launch()
    expect(app.conn.get().pairing?.deviceId).toBe('device 1')
    expect(app.getClient()?.state).toBe('ready')
    expect(phone.keys).toEqual(keys)
  })

  it('a failed pairing takes nothing from a paired phone, and an unpaired one can try again', async () => {
    const app = await paired()
    const keys = new Map(phone.keys)
    await expect(app.pair({ ...link, code: 'AAAAA-AAAAA' })).rejects.toThrow('Wrong or expired')
    expect(phone.keys).toEqual(keys)
    await vi.waitFor(() => expect(app.getClient()?.state).toBe('ready'))
    await app.unpair()
    await expect(app.pair({ ...link, code: 'AAAAA-AAAAA' })).rejects.toThrow('Wrong or expired')
    await app.pair(link)
    expect(app.conn.get().pairing?.deviceId).toBe('device 2')
  })

  it('still paired, at a new address: another server gets the same keys', async () => {
    const app = await paired()
    const keys = new Map(phone.keys)
    server.devices = []
    await app.pair({ ...link, url: 'http://192.168.1.3:7420' })
    expect(app.conn.get().pairing?.url).toBe('http://192.168.1.3:7420')
    expect(phone.keys).toEqual(keys)
  })
})

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { generateDeviceKey, softwareSigner, TastyDeskClient } from '@tasty-desk/protocol'
import { startSimServer } from '../scripts/sim-server.mjs'
import type { OrderGrant } from '../src/main/lock'
import { updateAgentSettings } from '../src/main/protection'
import type { AgentChange } from '../src/shared/desktop'
import type { AgentSettings } from '../src/shared/types'

/** Two windows editing agent settings at once, against a real simulator server (PR 13 review, M1). */
type Perms = AgentSettings['permissions']
const place = 'orders:place'
const modify = 'orders:modify'
const only = (p: Partial<Perms>) => ({ permissions: p as Perms })

let sim: { pair(p: string): { url: string; code: string }; stop(): Promise<void> }
let c: TastyDeskClient
let asked = 0
const declined = { assertUnlocked() {}, confirm: async (): Promise<OrderGrant> => (asked++, Promise.reject(new Error('declined'))) }
const allowed = { assertUnlocked() {}, confirm: async (): Promise<OrderGrant> => (asked++, { scope: '', valid: () => true, assertValid: () => {} }) }

const set = (patch: Partial<AgentSettings>) => c.call('agent.update', { patch })
const now = async () => (await c.call('agent.status')).settings
/** `c`, but another window's change lands after the settings were read and before this one is sent. */
const after = (other: Partial<AgentSettings>) =>
  ({
    call: async (m: string, p: unknown) => {
      if (m === 'agent.update') await set(other)
      return c.call(m as 'agent.update', p as never)
    }
  }) as Pick<TastyDeskClient, 'call'>

beforeAll(async () => {
  sim = await startSimServer()
  const { url, code } = sim.pair('all')
  const k = await generateDeviceKey()
  c = new TastyDeskClient({ url, signer: await softwareSigner(k.privateKeyPkcs8, k.publicKey), client: { name: 'test', platform: 'test', version: '1' } })
  await c.pair(code, 'test')
}, 30_000)
afterAll(async () => {
  c?.close()
  await sim?.stop()
})
beforeEach(async () => {
  asked = 0
  await set({ enabled: true, accounts: ['A', 'B'], requireApproval: false, maxNotional: 1000, ...only({ [place]: true, [modify]: true }) })
})

describe('agent settings changed by two windows at once', () => {
  it('two revocations both hold, even when each sends the whole permissions map', async () => {
    const { permissions } = await now()
    await Promise.all([place, modify].map((k) => updateAgentSettings(declined, c, { permissions: { ...permissions, [k]: false } })))
    expect((await now()).permissions).toMatchObject({ [place]: false, [modify]: false })
    expect(asked).toBe(0)
  })

  it('a permission enabled while another is revoked: the revocation holds, and nothing comes on without the check', async () => {
    for (const lock of [declined, allowed]) {
      await set(only({ [place]: false, [modify]: true }))
      const { permissions } = await now()
      asked = 0
      // Either may land first. The enabling window also sends its older view, with modify still on.
      const [enable] = await Promise.allSettled([
        updateAgentSettings(lock, c, { permissions: { ...permissions, [place]: true } }),
        updateAgentSettings(declined, c, only({ [modify]: false }))
      ])
      expect(asked).toBe(1)
      expect((await now()).permissions).toMatchObject({ [place]: lock === allowed && enable.status === 'fulfilled', [modify]: false })
    }
  })

  it('a change judged on older settings is refused when it would now loosen them', async () => {
    const cases: { start?: Partial<AgentSettings>; other: Partial<AgentSettings>; mine: AgentChange; asks: number }[] = [
      { other: { accounts: ['B'] }, mine: { accounts: { A: true } }, asks: 0 }, // would bring A back
      { other: { maxNotional: 100 }, mine: { maxNotional: 500 }, asks: 0 },
      { other: { enabled: false }, mine: { enabled: true }, asks: 0 },
      // Ticked while every order still asked; the other window has just turned that off.
      { start: { requireApproval: true, ...only({ [place]: false }) }, other: { requireApproval: false }, mine: only({ [place]: true }), asks: 0 },
      // Confirmed for what agents could do then, not for the permission added meanwhile.
      { start: { requireApproval: true, ...only({ [place]: false }) }, other: only({ [place]: true }), mine: { requireApproval: false }, asks: 1 }
    ]
    for (const { start, other, mine, asks } of cases) {
      await set({ enabled: true, accounts: ['A', 'B'], requireApproval: false, maxNotional: 1000, ...start })
      asked = 0
      const what = JSON.stringify(mine)
      await expect(updateAgentSettings(allowed, after(other), mine), what).rejects.toThrow('changed')
      expect(asked, what).toBe(asks)
      expect(await now(), what).toMatchObject(other)
      expect(await now(), what).not.toMatchObject(mine)
    }
  })

  it('taking one off a list never brings back what another window took off, also while approval is on', async () => {
    const start = { requireApproval: true, accounts: ['A', 'B'], allowedInstrumentTypes: ['Equity', 'Future'] } satisfies Partial<AgentSettings>
    for (const [other, mine, both] of [
      [{ accounts: ['A'] }, { accounts: { A: false } }, { accounts: [] }],
      [{ allowedInstrumentTypes: ['Equity'] }, { allowedInstrumentTypes: { Equity: false } }, { allowedInstrumentTypes: [] }]
    ] as [Partial<AgentSettings>, AgentChange, Partial<AgentSettings>][]) {
      // The other change is in before this window has read the settings, though it does not show it yet.
      await set({ ...start, ...other })
      await updateAgentSettings(declined, c, mine)
      expect(await now()).toMatchObject(both)
      // It comes between the read and the change: refused, to look again.
      await set(start)
      await expect(updateAgentSettings(declined, after(other), mine)).rejects.toThrow('changed')
      expect(await now()).toMatchObject(other)
      await updateAgentSettings(declined, c, mine)
      expect(await now()).toMatchObject(both)
    }
    await set(start)
    await updateAgentSettings(declined, after({ maxNotional: 50 }), { accounts: { A: false } })
    expect(await now()).toMatchObject({ ...start, accounts: ['B'], maxNotional: 50 })
  })

  it('a reduction still goes through on older settings', async () => {
    await updateAgentSettings(declined, after(only({ [modify]: false })), { requireApproval: true })
    await updateAgentSettings(declined, after({ maxNotional: 50 }), { enabled: false })
    expect(await now()).toMatchObject({ enabled: false, requireApproval: true, maxNotional: 50 })
  })
})

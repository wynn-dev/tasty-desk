import { describe, expect, it, vi } from 'vitest'
import type { AgentChange } from '../src/shared/desktop'
import type { AgentSettings } from '../src/shared/types'
import type { OrderGrant } from '../src/main/lock'
import { loosensUnapproved } from '@tasty-desk/core/agentSettings'
import { setServerReadOnly, updateAgentSettings, whileUnlocked } from '../src/main/protection'

const permissions = { 'market:read': true, 'account:read': true, 'orders:read': true, 'orders:preview': true, 'orders:place': false, 'orders:modify': false }
const base: AgentSettings = {
  enabled: false,
  port: 0,
  permissions,
  requireApproval: true,
  maxNotional: 1000,
  allowedInstrumentTypes: ['Equity'],
  maxActionsPerMinute: 10,
  accounts: ['A']
}

const more: Partial<AgentSettings>[] = [
  { enabled: true },
  { permissions: { ...permissions, 'orders:place': true } },
  { accounts: ['A', 'B'] },
  { allowedInstrumentTypes: ['Equity', 'Future'] },
  { maxNotional: 5000 },
  { maxActionsPerMinute: 20 }
]

describe('loosening the server needs a fresh check (round 3, finding 4)', () => {
  it('asks when approval goes off, or when agents without approval get more', () => {
    expect(loosensUnapproved(base, { requireApproval: false })).toBe(true)
    for (const patch of more) {
      expect(loosensUnapproved(base, patch), JSON.stringify(patch)).toBe(false) // each order still asks
      expect(loosensUnapproved({ ...base, requireApproval: false }, patch), JSON.stringify(patch)).toBe(true)
    }
  })

  it('does not ask for less', () => {
    const loose = { ...base, enabled: true, requireApproval: false }
    for (const patch of [{ requireApproval: true }, { enabled: false }, { accounts: [] }, { maxNotional: 10 }, { maxActionsPerMinute: 1 }, { permissions }])
      expect(loosensUnapproved(loose, patch), JSON.stringify(patch)).toBe(false)
  })

  const setup = () => {
    const calls: string[] = []
    const c = { call: vi.fn(async (m: string) => (calls.push(m), { settings: base })) }
    const lock = { assertUnlocked: vi.fn(), confirm: vi.fn(async (_what: string): Promise<OrderGrant> => ({ scope: '', valid: () => true, assertValid: () => {} })) }
    return { calls, c: c as never, lock }
  }

  it('sends nothing when locked, declined, or locked right after the check', async () => {
    const locked = () => {
      throw new Error('locked')
    }
    for (const breakIt of [
      (l: ReturnType<typeof setup>['lock']) => l.assertUnlocked.mockImplementation(locked),
      (l: ReturnType<typeof setup>['lock']) => l.confirm.mockRejectedValue(new Error('locked')),
      (l: ReturnType<typeof setup>['lock']) => l.confirm.mockResolvedValue({ scope: '', valid: () => false, assertValid: locked })
    ]) {
      const { calls, c, lock } = setup()
      breakIt(lock)
      await expect(setServerReadOnly(lock, c, false)).rejects.toThrow('locked')
      await expect(updateAgentSettings(lock, c, { requireApproval: false })).rejects.toThrow('locked')
      expect(calls.filter((m) => m !== 'agent.status')).toEqual([])
    }
  })

  it('sends what can only protect more at once, and reads first for all else', async () => {
    for (const [patch, sent] of [
      [{ requireApproval: true }, ['agent.update']],
      [{ enabled: false }, ['agent.update']],
      [{ permissions: { 'orders:place': false } }, ['agent.update']],
      [{ requireApproval: true, enabled: true }, ['agent.status', 'agent.update']],
      [{ requireApproval: false }, ['agent.status', 'agent.update']],
      [{ permissions: { 'orders:place': true } }, ['agent.status', 'agent.update']],
      [{ accounts: { A: false } }, ['agent.status', 'agent.update']],
      [{ maxNotional: 1 }, ['agent.status', 'agent.update']]
    ] as [AgentChange, string[]][]) {
      const { calls, c, lock } = setup()
      await updateAgentSettings(lock, c, patch)
      expect(calls, JSON.stringify(patch)).toEqual(sent)
    }
  })

  it('turning read-only on never asks', async () => {
    const { calls, c, lock } = setup()
    await setServerReadOnly(lock, c, true)
    expect(lock.confirm).not.toHaveBeenCalled()
    expect(calls).toEqual(['server.setReadOnly'])
  })
})

describe('pairing with and forgetting a server need the app unlocked', () => {
  it('does nothing while locked, and passes everything through once unlocked', async () => {
    let locked = true
    const lock = {
      assertUnlocked: () => {
        if (locked) throw new Error('Tasty Desk is locked. Unlock it first.')
      }
    }
    const pair = vi.fn(async (_e: unknown, input: { link: string }) => `paired ${input.link}`)
    const guarded = whileUnlocked(lock, pair)
    expect(() => guarded(null, { link: 'L' })).toThrow(/locked/)
    expect(pair).not.toHaveBeenCalled()
    // An app with the lock off, or one that was unlocked (the first pairing too), is not locked.
    locked = false
    await expect(guarded(null, { link: 'L' })).resolves.toBe('paired L')
    expect(pair).toHaveBeenCalledWith(null, { link: 'L' })
  })
})

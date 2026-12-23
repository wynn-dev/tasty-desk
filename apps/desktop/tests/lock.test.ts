import { describe, expect, it, vi } from 'vitest'
import type { LockSettings } from '../src/shared/desktop'
import type { OrderIntent } from '../src/shared/types'

const events = vi.hoisted(() => new Map<string, () => void>())
vi.mock('electron', () => ({
  app: { isPackaged: false },
  powerMonitor: { on: (name: string, fn: () => void) => events.set(name, fn), getSystemIdleTime: () => 0 },
  systemPreferences: { canPromptTouchID: () => true, promptTouchID: async () => {} }
}))

const { AppLock, orderPrompt } = await import('../src/main/lock')

type Result = { ok: true } | { ok: false; error: string; unavailable?: boolean }

/** A scripted Touch ID: every prompt waits until the test settles it. */
function scripted() {
  const prompts: { reason: string; settle(r: Result): void }[] = []
  let open = 0
  let maxOpen = 0
  const auth = (reason: string) =>
    new Promise<Result>((resolve) => {
      open++
      maxOpen = Math.max(maxOpen, open)
      prompts.push({
        reason,
        settle: (r) => {
          open--
          resolve(r)
        }
      })
    })
  return { auth, prompts, maxOpen: () => maxOpen }
}

const make = (auth: (r: string) => Promise<Result>, orderAuth: 'every' | 'unlock' = 'every') =>
  new AppLock({ enabled: true, idleMinutes: 5, orderAuth }, () => {}, () => {}, auth)

const tick = () => new Promise((r) => setTimeout(r, 0))

describe('H4: order authorization', () => {
  it('serializes distinct prompts: two actions never share one Touch ID', async () => {
    const t = scripted()
    const lock = make(t.auth)
    const a = lock.authorize('intent:A', 'send order A', 'production')
    const b = lock.authorize('intent:B', 'send order B', 'production')
    await tick()
    expect(t.prompts.map((p) => p.reason)).toEqual(['send order A'])
    t.prompts[0].settle({ ok: true })
    const ga = await a
    await tick()
    expect(t.prompts.map((p) => p.reason)).toEqual(['send order A', 'send order B'])
    t.prompts[1].settle({ ok: true })
    const gb = await b
    expect(ga.scope).toBe('intent:A')
    expect(gb.scope).toBe('intent:B')
    expect(t.maxOpen()).toBe(1)
  })

  it('a send that needs something else first ends with a lock since its press, also once unlocked again', async () => {
    const lock = make(async () => ({ ok: true }), 'unlock')
    const pressed = lock.press()
    lock.lockNow()
    const whileLocked = lock.press()
    await lock.unlock()
    for (const press of [pressed, whileLocked]) await expect(lock.authorize('intent:A', 'send order A', 'mock', press)).rejects.toThrow('was locked')
    await expect(lock.authorize('intent:A', 'send order A', 'mock', lock.press())).resolves.toMatchObject({ scope: 'intent:A' })
  })

  it('a declined prompt refuses only its own action', async () => {
    const t = scripted()
    const lock = make(t.auth)
    const a = lock.authorize('intent:A', 'A', 'production')
    const b = lock.authorize('intent:B', 'B', 'production')
    await tick()
    t.prompts[0].settle({ ok: false, error: 'Cancelled' })
    await expect(a).rejects.toThrow(/cancelled/i)
    await tick()
    t.prompts[1].settle({ ok: true })
    await expect(b).resolves.toMatchObject({ scope: 'intent:B' })
  })

  it.each(['sleep', 'screen', 'manual'])('a second lock (%s) requires a fresh unlock even with a prompt open', async (reason) => {
    const t = scripted()
    const lock = make(t.auth, 'unlock')
    lock.lockNow()
    const old = lock.unlock()
    lock.lockNow(reason)
    const fresh = lock.unlock()
    t.prompts[0].settle({ ok: true })
    expect(await old).toMatchObject({ locked: true, reason, authenticating: true })
    await expect(lock.authorize('intent:A', 'A', 'mock')).rejects.toThrow(/locked/i)
    const same = lock.unlock()
    expect(t.prompts).toHaveLength(2)
    t.prompts[1].settle({ ok: false, error: 'Cancelled' })
    expect((await fresh).locked).toBe(true)
    expect((await same).locked).toBe(true)
    const retry = lock.unlock()
    t.prompts[2].settle({ ok: true })
    expect((await retry).locked).toBe(false)
    expect((await lock.authorize('intent:B', 'B', 'mock')).valid()).toBe(true)
    expect(t.prompts).toHaveLength(3)
  })

  it('system events void order grants even when automatic locking is disabled', async () => {
    const lock = new AppLock({ enabled: false, idleMinutes: 5, orderAuth: 'unlock' }, () => {}, () => {}, async () => ({ ok: true }))
    lock.start()
    const grant = await lock.authorize('intent:A', 'A', 'mock')
    events.get('suspend')!()
    expect(grant.valid()).toBe(false)
    expect(lock.isLocked).toBe(false)
    lock.lockNow()
    const unlocking = lock.unlock()
    events.get('lock-screen')!()
    expect((await unlocking).locked).toBe(true)
  })

  it('locking during the prompt refuses the action even if Touch ID then succeeds', async () => {
    const t = scripted()
    const lock = make(t.auth)
    const a = lock.authorize('intent:A', 'A', 'production')
    await tick()
    lock.lockNow('screen')
    t.prompts[0].settle({ ok: true })
    await expect(a).rejects.toThrow(/locked/i)
  })

  it('locking invalidates grants already given (e.g. an SDK retry after a reconnect)', async () => {
    const lock = make(async () => ({ ok: true }))
    const g = await lock.authorize('intent:A', 'A', 'production')
    expect(g.valid()).toBe(true)
    lock.lockNow('idle')
    expect(g.valid()).toBe(false)
    expect(() => g.assertValid()).toThrow(/locked/i)
  })

  it('refuses while locked without prompting', async () => {
    const auth = vi.fn(async () => ({ ok: true }) as Result)
    const lock = make(auth)
    lock.lockNow('manual')
    await expect(lock.authorize('intent:A', 'A', 'production')).rejects.toThrow(/locked/i)
    expect(auth).not.toHaveBeenCalled()
  })

  it('fails closed when user presence cannot be established, except in the simulator', async () => {
    const lock = make(async () => ({ ok: false, error: 'Passcode not set', unavailable: true }))
    await expect(lock.authorize('intent:A', 'A', 'production')).rejects.toThrow(/user presence/i)
    await expect(lock.authorize('intent:A', 'A', 'sandbox')).rejects.toThrow(/user presence/i)
    await expect(lock.authorize('intent:A', 'A', 'unknown')).rejects.toThrow(/user presence/i)
    await expect(lock.authorize('intent:A', 'A', 'mock')).resolves.toMatchObject({ scope: 'intent:A' })
  })

  it('"once per unlock" grants are still bound to their action and die with the next lock', async () => {
    const auth = vi.fn(async () => ({ ok: true }) as Result)
    const lock = make(auth, 'unlock')
    lock.lockNow('launch')
    await lock.unlock()
    const g = await lock.authorize('intent:A', 'A', 'production')
    expect(auth).toHaveBeenCalledTimes(1)
    expect(g.scope).toBe('intent:A')
    lock.lockNow('sleep')
    expect(g.valid()).toBe(false)
  })
})

describe('only a successful check counts as presence (round 3, finding 3)', () => {
  const none: Result = { ok: false, error: 'Passcode not set', unavailable: true }

  it('an unlock without a working authenticator shows the desk but authorizes nothing', async () => {
    const auth = vi.fn(async () => none)
    const lock = make(auth, 'unlock')
    lock.lockNow('launch')
    expect((await lock.unlock()).locked).toBe(false)
    await expect(lock.authorize('intent:A', 'A', 'production')).rejects.toThrow(/user presence/i)
    expect(auth).toHaveBeenCalledTimes(2)
  })

  it('the simulator exception never carries over to a live order', async () => {
    const lock = make(async () => none, 'unlock')
    await expect(lock.authorize('intent:sim', 'sim', 'mock')).resolves.toMatchObject({ scope: 'intent:sim' })
    await expect(lock.authorize('intent:live', 'live', 'production')).rejects.toThrow(/user presence/i)
  })
})

describe('the lock cannot be weakened quietly (round 3, finding 4)', () => {
  const setup = (settings: Partial<LockSettings> = {}) => {
    const auth = vi.fn(async (_reason: string) => ({ ok: true }) as Result)
    const save = vi.fn()
    const lock = new AppLock({ enabled: true, idleMinutes: 5, orderAuth: 'every', ...settings }, save, () => {}, auth)
    return { auth, save, lock }
  }

  it('refuses every change while locked and keeps the settings', async () => {
    const { auth, save, lock } = setup()
    lock.lockNow('manual')
    for (const patch of [{ enabled: false }, { orderAuth: 'unlock' }, { idleMinutes: 60 }, { idleMinutes: 1 }] as Partial<LockSettings>[])
      await expect((async () => lock.update(patch))()).rejects.toThrow(/locked/i)
    expect(lock.state().settings).toEqual({ enabled: true, idleMinutes: 5, orderAuth: 'every' })
    expect(save).not.toHaveBeenCalled()
    expect(auth).not.toHaveBeenCalled()
  })

  it('weakening needs a fresh check; declined or unavailable leaves it as it was', async () => {
    const { auth, save, lock } = setup()
    const weaker: Partial<LockSettings>[] = [{ enabled: false }, { orderAuth: 'unlock' }, { idleMinutes: 60 }, { idleMinutes: 0 }]
    for (const r of [{ ok: false, error: 'Cancelled' }, { ok: false, error: 'Passcode not set', unavailable: true }] as Result[]) {
      auth.mockResolvedValue(r)
      for (const patch of weaker) await expect((async () => lock.update(patch))()).rejects.toThrow(/not changed/i)
    }
    expect(auth).toHaveBeenCalledTimes(8)
    expect(save).not.toHaveBeenCalled()
    expect(lock.state().settings).toEqual({ enabled: true, idleMinutes: 5, orderAuth: 'every' })
    auth.mockResolvedValue({ ok: true })
    expect((await lock.update({ idleMinutes: 60 })).settings.idleMinutes).toBe(60)
  })

  it('the prompt names everything a change gives up', async () => {
    const { auth, lock } = setup()
    await lock.update({ enabled: false, orderAuth: 'unlock' })
    expect(auth.mock.calls).toEqual([['turn off the app lock and stop asking for every order']])
  })

  it('strengthening, or no change, never asks', async () => {
    const { auth, lock } = setup({ enabled: false, idleMinutes: 0, orderAuth: 'every' })
    await lock.update({ enabled: true })
    await lock.update({ idleMinutes: 60 })
    await lock.update({ idleMinutes: 5 })
    await lock.update({ idleMinutes: 5, orderAuth: 'every' })
    expect(auth).not.toHaveBeenCalled()
  })

  it('a longer "once per unlock" window counts as weaker even when it adds idle locking', async () => {
    const { auth, lock } = setup({ idleMinutes: 0, orderAuth: 'unlock' })
    await lock.update({ idleMinutes: 60 })
    expect(auth).toHaveBeenCalledTimes(1)
  })

  it('a policy change clears what earlier checks allowed', async () => {
    const { auth, lock } = setup()
    lock.lockNow('launch')
    await lock.unlock()
    const before = await lock.authorize('intent:A', 'A', 'production')
    await lock.update({ orderAuth: 'unlock' })
    expect(before.valid()).toBe(false)
    const n = auth.mock.calls.length
    await lock.authorize('intent:B', 'B', 'production') // asks: the unlock predates the policy
    expect(auth).toHaveBeenCalledTimes(n + 1)
    await lock.authorize('intent:C', 'C', 'production') // once per unlock from here on
    expect(auth).toHaveBeenCalledTimes(n + 1)
  })

  it('locking while the confirmation is up leaves the settings alone', async () => {
    const t = scripted()
    const lock = make(t.auth)
    const p = (async () => lock.update({ enabled: false }))()
    p.catch(() => {})
    await tick()
    expect(t.prompts).toHaveLength(1)
    lock.lockNow('screen')
    t.prompts[0].settle({ ok: true })
    await expect(p).rejects.toThrow(/locked/i)
    expect(lock.state().settings.enabled).toBe(true)
  })
})

describe('requests never outlive a lock (round 3, finding 5)', () => {
  for (const when of ['before', 'during'] as const)
    it(`an order queued just ${when} a lock is refused after the unlock`, async () => {
      const t = scripted()
      const lock = make(t.auth, 'unlock')
      const first = lock.authorize('intent:A', 'A', 'production')
      first.catch(() => {})
      await tick()
      const queue = () => {
        const p = lock.authorize('intent:B', 'B', 'production')
        p.catch(() => {})
        return p
      }
      let second = when === 'before' ? queue() : undefined
      lock.lockNow('manual')
      second ??= queue()
      const unlocking = lock.unlock()
      t.prompts[1].settle({ ok: true })
      await unlocking
      t.prompts[0].settle({ ok: true })
      await expect(first).rejects.toThrow(/locked/i)
      await expect(second).rejects.toThrow(/locked/i)
      expect(t.prompts).toHaveLength(2)
    })

  it('a request made while locked is refused at once, not when the queue drains', async () => {
    const t = scripted()
    const lock = make(t.auth)
    lock.authorize('intent:A', 'A', 'production').catch(() => {})
    await tick()
    lock.lockNow('manual')
    const refused = vi.fn()
    lock.authorize('intent:B', 'B', 'production').catch(refused)
    await tick()
    expect(refused).toHaveBeenCalledTimes(1)
  })
})

it('Touch ID names an option as the ticket does, not by its code', () => {
  const intent = { operation: 'place', summary: ['Sell to Open 1 AAPL  261224C00267500 (Equity Option)', 'Limit $1.50 credit, Day'] } as unknown as OrderIntent
  expect(orderPrompt('orders.submit', { intentId: 'i' }, new Map([['i', intent]]))).toBe('send an order: Sell to Open 1 AAPL 12/24/26 267.5C (Equity Option), Limit $1.50 credit, Day')
})

import { describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: { isPackaged: false },
  powerMonitor: { on: () => {}, getSystemIdleTime: () => 0 },
  systemPreferences: { canPromptTouchID: () => true, promptTouchID: async () => {} }
}))

const { AppLock } = await import('../src/main/lock')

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

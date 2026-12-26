// The app lock, as a table: whatever is open × how the app came to be locked ×
// how the unlock ends. Beneath the lock screen nothing that acts gets out, and
// nothing that was open is closed.
import { METHOD_PERMISSION, type MethodName } from '@tasty-desk/protocol'
import type { AgentApproval } from '@tasty-desk/core/types'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { intentOf } from './intents'

type AppState = 'active' | 'inactive' | 'background'
type Answer = 'cancelled' | 'failed' | 'succeeded'

const phone = vi.hoisted(() => ({
  storage: new Map<string, string>(),
  state: 'active' as string,
  listeners: new Set<(s: string) => void>(),
  /** the iPhone's own light or dark, and who hears of a change */
  scheme: 'dark',
  schemeListeners: new Set<() => void>(),
  /** what canEvaluatePolicy says: 0 is ready, else the LAError code */
  error: 0,
  prompts: 0,
  /** answers the open prompt */
  answer: undefined as undefined | { resolve(ok: boolean): void; reject(e: Error): void },
  signed: [] as string[],
  onSign: undefined as undefined | (() => void),
  /** what the native lock window was last told */
  shown: { locked: false, coverAway: false, button: '', message: '', busy: false, dark: true },
  /** the window still covers an app that came back */
  cameBack: 0,
  tapUnlock: () => {},
  /** a touch or typing anywhere in the app, a sheet included */
  use: () => {}
}))

vi.mock('one', () => ({
  getSystemScheme: () => phone.scheme,
  onUserSchemeChange: (l: () => void) => (phone.schemeListeners.add(l), l(), () => phone.schemeListeners.delete(l)),
  One: {
    Storage: {
      getItem: (k: string) => phone.storage.get(k) ?? null,
      setItem: (k: string, v: string) => void phone.storage.set(k, v),
      removeItem: (k: string) => void phone.storage.delete(k)
    },
    AppState: { current: () => phone.state, subscribe: (l: (s: string) => void) => (phone.listeners.add(l), () => phone.listeners.delete(l)) },
    LocalAuthentication: {
      canEvaluatePolicy: () => ({ available: !phone.error, biometryType: 'faceID', errorCode: phone.error || undefined }),
      evaluatePolicy: () => (phone.prompts++, new Promise<boolean>((resolve, reject) => (phone.answer = { resolve, reject })))
    }
  }
}))
vi.mock('../lib/lockWindow', () => ({
  LockWindow: {
    update: async (locked: boolean, coverAway: boolean, button: string, message: string, busy: boolean, dark: boolean) => void (phone.shown = { locked, coverAway, button, message, busy, dark }),
    cameBack: async () => void phone.cameBack++,
    onUnlock: (cb: () => void) => ((phone.tapUnlock = cb), () => {}),
    onUse: (cb: () => void) => ((phone.use = cb), () => {})
  }
}))
vi.mock('../lib/quotes', () => ({ getQuote: () => undefined, isFresh: () => false, applyBatch: () => {}, markAllStale: () => {}, seedQuotes: () => {}, snapshotQuotes: () => ({}) }))
vi.mock('../lib/keys', () => {
  const key = { publicKey: 'BAAA', secureEnclave: true }
  return {
    DeskKeys: {
      publicKey: async () => key,
      ensureKey: async () => key,
      deleteKey: async () => true,
      processStartMs: async () => 0,
      sign: async (_: string, __: Uint8Array, words: string) => {
        phone.signed.push(words)
        phone.onSign?.()
        return new Uint8Array(8)
      }
    }
  }
})

const MIN = 60_000
const settle = () => vi.advanceTimersByTimeAsync(0)

async function go(state: AppState) {
  phone.state = state
  for (const l of phone.listeners) l(state)
  await settle()
}

let stop = () => {}
/** Start the app on this phone (what ran of it before is gone), paired unless said otherwise. */
async function launch(paired = true) {
  vi.resetModules()
  stop()
  phone.answer = undefined
  phone.shown = { ...phone.shown, locked: false, message: '' }
  if (paired) phone.storage.set('td.pairing', JSON.stringify({ pairing: { url: 'ws://sim', deviceId: 'dev', pairedAt: '' } }))
  const app = {
    ...(await import('../lib/lock')),
    ...(await import('../lib/conn')),
    ...(await import('../lib/deskClient')),
    ...(await import('../lib/orders')),
    ...(await import('../lib/state')),
    ...(await import('../lib/data'))
  }
  app.initLock()
  stop = app.watchLock()
  // a client that is offline: what gets past the lock ends at "Not connected"
  await app.start()
  app.getClient()?.close()
  await settle()
  return app
}
type App = Awaited<ReturnType<typeof launch>>

async function answer(how: Answer) {
  if (how === 'failed') phone.answer!.reject(new Error('no match'))
  else phone.answer!.resolve(how === 'succeeded')
  phone.answer = undefined
  await settle()
}

async function open(paired = true) {
  const app = await launch(paired)
  if (app.lock.get().locked) await answer('succeeded')
  expect(app.lock.get().locked).toBe(false)
  return app
}

const request = { id: 'ask', title: 'BUY 1 AAPL', lines: [], env: 'SIMULATOR', expiresAt: 0, intentId: 'i1' } as unknown as AgentApproval

/**
 * Everything a sheet, a dialog or the desk itself can set off. Each is asked
 * for directly, as a control still reachable beneath the lock screen would.
 */
const ACTIONS: Record<string, (a: App) => unknown> = {
  'Settings: lock on open off': (a) => a.changeSettings({ lockOnOpen: false }),
  'Settings: never lock after idle': (a) => a.changeSettings({ lockAfterMinutes: 0 }),
  'Settings: read-only on': (a) => a.setReadOnly(true),
  'Settings: turn on the trade key': (a) => a.setUpTradeKey(),
  'Settings: unpair': (a) => a.unpair(),
  'Pairing: another server': (a) => a.pair({ url: 'http://127.0.0.1:1', code: '7KQ2M-9XD4P', name: 'x' }),
  'Settings: read-only off': (a) => a.setReadOnly(false),
  'Agent request: reject': (a) => a.answerApproval(request, false),
  'Agent request: approve': (a) => a.answerApproval(request, true, intentOf()),
  'Account: review a cancel': (a) => a.call('orders.prepareCancel', { accountNumber: 'SIM0001', orderId: '7', clientRequestId: 'r' }),
  'Account: review another cancel after an unknown one': (a) => a.call('orders.cancelAgain', { accountNumber: 'SIM0001', intentId: 'c', clientRequestId: 'r' }),
  'Account: switch': (a) => a.call('account.select', { accountNumber: 'SIM0002' }),
  'Ticket: review an order': (a) => a.call('orders.preview', {} as never)
}

/** What is open, kept in state that only closing it changes. */
const OPEN: Record<string, (a: App) => { still(): boolean }> = {
  'the desk with a staged order': (a) => {
    const staged = { ...a.ticket.get(), quantity: 3 }
    a.ticket.set(staged)
    return { still: () => a.ticket.get() === staged }
  },
  'an agent request': (a) => {
    a.approvals.set([request])
    return { still: () => a.approvals.get()[0] === request }
  },
  'a full-screen chart': (a) => {
    a.ui.set((s) => ({ ...s, chartFullscreen: true }))
    return { still: () => a.ui.get().chartFullscreen }
  }
}

const LOCKED_BY: Record<string, (a: App) => Promise<App>> = {
  'idle timeout': async (a) => {
    await vi.advanceTimersByTimeAsync(5 * MIN + 15_000)
    return a
  },
  'return from background': async (a) => {
    await go('inactive')
    await go('background')
    vi.setSystemTime(Date.now() + 6 * MIN) // suspended: no timer runs
    await go('inactive')
    await go('active')
    return a
  },
  'cold start': () => launch()
}

beforeEach(() => {
  vi.useFakeTimers({ now: 1_800_000_000_000 })
  vi.stubGlobal('WebSocket', class { close() {} send() {} addEventListener() {} })
  vi.stubGlobal('requestAnimationFrame', (cb: () => void) => setTimeout(cb, 16))
  phone.storage.clear()
  phone.state = 'active'
  phone.error = 0
  phone.prompts = 0
  phone.signed = []
  phone.onSign = undefined
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe.each(Object.keys(LOCKED_BY))('locked by %s', (by) => {
  describe.each(Object.keys(OPEN))('over %s', (what) => {
    it.each<Answer>(['cancelled', 'failed', 'succeeded'])('unlock %s', async (how) => {
      let app = await open()
      let held = OPEN[what](app)
      phone.prompts = 0
      const cold = by === 'cold start'
      app = await LOCKED_BY[by](app)
      // a new process keeps no ticket; what arrives while it is locked is held as well
      if (cold) held = OPEN[what](app)

      expect(app.lock.get().locked).toBe(true)
      expect(phone.shown.locked).toBe(true)
      expect(phone.prompts).toBe(1)

      await answer(how)
      const locked = how !== 'succeeded'
      expect(app.lock.get()).toMatchObject({ locked, prompting: false })
      expect(phone.shown).toMatchObject({ locked, busy: false, message: how === 'failed' ? 'Not recognized. Try again.' : '' })
      expect(held.still()).toBe(true)

      if (locked) {
        const before = app.settings.get()
        for (const act of Object.values(ACTIONS)) await expect((async () => act(app))()).rejects.toThrow('Tasty Desk is locked')
        expect(app.settings.get()).toEqual(before)
        expect(app.conn.get().pairing).not.toBeNull()
        expect(phone.signed).toEqual([])
        // never asked again by itself, and the button on the lock screen does
        await vi.advanceTimersByTimeAsync(10 * MIN)
        expect(phone.prompts).toBe(1)
        phone.tapUnlock()
        await settle()
        expect(phone.shown).toMatchObject({ busy: true, message: '' })
        await answer('succeeded')
        expect(phone.shown.locked).toBe(false)
        expect(held.still()).toBe(true)
      }
      app.changeSettings({ lockAfterMinutes: 0 })
      expect(app.settings.get().lockAfterMinutes).toBe(0)
    })
  })
})

describe('what acts', () => {
  const client = (a: App) => new a.DeskClient({ url: 'ws://sim', signer: { publicKey: '', sign: async () => new Uint8Array() }, client: { name: '', version: '', platform: 'ios' } })
  const methods = Object.keys(METHOD_PERMISSION) as MethodName[]
  // Reading, and keeping what is already on this phone in step with the server.
  const RUNS_ON = [
    ...['status', 'device.me', 'symbols.resolve', 'symbols.search', 'chain.get', 'account.snapshot', 'account.snapshots', 'account.todayOrders', 'watchlists.remote'],
    ...['quotes.sub', 'quotes.unsub', 'candles.sub', 'candles.unsub', 'ts.sub', 'ts.unsub', 'intents.get', 'intents.list', 'intents.recheck', 'agent.status'],
    ...['jobs.kinds', 'jobs.start', 'jobs.cancel', 'state.get', 'state.set', 'state.delete', 'watchlists.get', 'watchlists.set'],
    ...['market.metrics', 'market.metrics.sub', 'market.metrics.unsub', 'analytics.surface.subscribe', 'analytics.surface.unsubscribe'],
    // kept on the server as the watchlists are, and no order; the phone does not use them yet
    ...['alerts.list', 'alerts.add', 'alerts.move', 'alerts.remove'],
    // only looks whether there is a new server version; installing it (server.update) is refused
    ...['server.updateStatus', 'server.checkUpdate']
  ]

  it('every method of the protocol is refused while locked, except those that act on nothing', async () => {
    const app = await launch()
    const c = client(app)
    const refused: string[] = []
    const passed: string[] = []
    for (const m of methods) {
      const e = await (c.call as (m: MethodName) => Promise<unknown>)(m).catch((x: Error) => x)
      ;(e instanceof app.LockedError ? refused : passed).push(m)
    }
    expect(passed.sort()).toEqual(RUNS_ON.sort())
    await answer('succeeded')
    for (const m of refused as MethodName[]) await expect((c.call as (m: MethodName) => Promise<unknown>)(m)).rejects.toThrow('Not connected')
  })

  it('an order confirmed as the app locks is not sent, and says so', async () => {
    const app = await open()
    const c = client(app)
    const sent = vi.fn()
    Object.assign(c, { _state: 'ready', session: { nonce: 'n' }, _server: { id: 's' }, send: sent, ws: { readyState: 1 } })
    Object.assign((c as unknown as { opts: object }).opts, { deviceId: 'dev' })
    phone.onSign = () => app.lockNow()
    const { confirmTrade } = await import('../lib/device')
    const cancel = () => c.submitConfirmed(intentOf({ operation: 'cancel', targetOrderId: '7' }), confirmTrade, 'CANCEL')
    await expect(cancel()).rejects.toThrow('Tasty Desk is locked. Nothing was sent or changed.')
    expect(phone.signed).toEqual(['CANCEL'])
    // and now locked, not even the prompt comes up
    await expect(cancel()).rejects.toThrow('Tasty Desk is locked')
    expect(phone.signed).toEqual(['CANCEL'])
    expect(sent).not.toHaveBeenCalled()
  })
})

describe('no way around the lock', () => {
  it('too many failed attempts keep it locked, now and after a cold start', async () => {
    await launch()
    phone.error = -8
    await answer('failed')
    expect(phone.shown).toMatchObject({ locked: true, message: 'Too many attempts. Lock this iPhone, unlock it with its passcode, then try again.' })
    await launch()
    expect(phone.shown.locked).toBe(true)
    phone.error = 0
    phone.tapUnlock()
    await settle()
    await answer('succeeded')
    expect(phone.shown.locked).toBe(false)
  })

  it('locks after idle although Face ID is locked out', async () => {
    const app = await open()
    phone.error = -8
    await LOCKED_BY['idle timeout'](app)
    expect(app.lock.get().locked).toBe(true)
  })

  it('Face ID turned off for the app keeps a lock that has worked before', async () => {
    await open()
    phone.error = -6
    const app = await launch() // iOS ends the app when that switch changes
    expect(app.lock.get()).toMatchObject({ locked: true, message: 'Face ID is off for Tasty Desk. Turn it on in iPhone Settings, then try again.' })
  })

  it.each([
    ['Face ID never allowed', -6],
    ['nothing enrolled', -7],
    ['no passcode', -5]
  ])('%s: the app cannot lock, and does not shut the owner out', async (_, code) => {
    phone.error = code
    const app = await launch()
    expect(app.lock.get().locked).toBe(false)
    expect(phone.shown).toMatchObject({ locked: false, coverAway: false })
  })

  it('a phone that is not paired has nothing to lock: the pairing link opened later still works', async () => {
    const app = await launch(false)
    await LOCKED_BY['return from background'](app)
    expect(app.lock.get().locked).toBe(false)
    expect(phone.shown.coverAway).toBe(false)
  })
})

describe('in use', () => {
  it('touches and typing in a sheet keep it unlocked, and it locks once they stop', async () => {
    const app = await open()
    for (let i = 0; i < 12; i++) {
      await vi.advanceTimersByTimeAsync(MIN)
      phone.use()
    }
    expect(app.lock.get().locked).toBe(false)
    await vi.advanceTimersByTimeAsync(5 * MIN + 15_000)
    expect(app.lock.get().locked).toBe(true)
  })
})

describe('away', () => {
  it('covers the app in the app switcher while any lock is on, and uncovers it once back', async () => {
    const app = await open()
    expect(phone.shown.coverAway).toBe(true)
    phone.cameBack = 0
    await go('inactive')
    await go('background')
    expect(phone.cameBack).toBe(0)
    await go('active')
    expect(app.lock.get().locked).toBe(false)
    expect(phone.cameBack).toBe(1)

    app.changeSettings({ lockOnOpen: false })
    await settle()
    expect(phone.shown.coverAway).toBe(true)
    app.changeSettings({ lockAfterMinutes: 0 })
    await settle()
    expect(phone.shown.coverAway).toBe(false)
  })

  it('is light or dark as the iPhone is by then, when Appearance is System', async () => {
    const app = await open()
    app.settings.set((s) => ({ ...s, appearance: 'system' }))
    for (const scheme of ['light', 'dark']) {
      phone.scheme = scheme
      for (const l of phone.schemeListeners) l()
      await settle()
      expect(phone.shown.dark).toBe(scheme === 'dark')
    }
  })

  it('asks for Face ID once it is active, not while it is in the background', async () => {
    const app = await open()
    phone.prompts = 0
    phone.state = 'background'
    for (const l of phone.listeners) l('background')
    await vi.advanceTimersByTimeAsync(6 * MIN)
    expect(phone.prompts).toBe(0)
    await go('active')
    expect(app.lock.get().locked).toBe(true)
    expect(phone.prompts).toBe(1)
  })

  it('the Face ID prompt itself, which makes the app inactive, asks for nothing more', async () => {
    const app = await launch()
    await go('inactive')
    await answer('cancelled')
    await go('active')
    expect(app.lock.get().locked).toBe(true)
    expect(phone.prompts).toBe(1)
  })
})

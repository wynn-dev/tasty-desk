import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ServerUpdate } from '@tasty-desk/protocol'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ServerUpdateSync } from '../src/main/serverUpdate'
import { anyNewer, SERVER_BY_HAND, serverNext, serverUnsure, serverWords, toUpdate, type ServerHalf, type UpdateFail, type Updates } from '../src/shared/update'

const update = (patch: Partial<ServerUpdate> = {}): ServerUpdate => ({ version: '0.2.7', latest: '0.2.8', state: 'available', requested: false, canUpdate: true, automatic: true, ...patch })
const updated = { from: '0.2.7', to: '0.2.8', at: 50, result: 'updated' as const }

describe('following the server through its update', () => {
  beforeEach(() => void vi.useFakeTimers())
  afterEach(() => void vi.useRealTimers())

  function start(features = ['server.update'], permissions = ['read', 'trade']) {
    const on = new Map<string, (p?: unknown) => void>()
    const server = { says: update() as ServerUpdate | Error }
    const c = {
      state: 'idle', features, server: { version: '0.2.7' }, device: { permissions },
      on: (e: string, cb: (p?: unknown) => void) => (on.set(e, cb), () => void on.delete(e)),
      call: vi.fn(async (_method: string) => {
        if (server.says instanceof Error) throw server.says
        return server.says
      })
    }
    const notify = vi.fn()
    const sync = new ServerUpdateSync({ notify, awayMs: 1000 })
    const to = async (state: string) => {
      c.state = state
      on.get('state')?.()
      if (state === 'ready') on.get('ready')?.()
      await vi.advanceTimersByTimeAsync(0)
    }
    sync.attach(c as never)
    /** presses, and what came of it once it is known */
    const press = async () => {
      const press = { done: undefined as boolean | undefined }
      void sync.press().then((ok) => (press.done = ok))
      await vi.advanceTimersByTimeAsync(0)
      return press
    }
    const event = async (u: ServerUpdate) => (on.get('serverUpdate')!(u), vi.advanceTimersByTimeAsync(0))
    return { sync, c, server, to, press, event, notify }
  }

  it('is done once the server is back with the new version, and sends nothing meanwhile', async () => {
    const { sync, server, to, press, event } = start()
    await to('ready')
    expect(sync.view()).toMatchObject({ connected: true, able: true, may: true, version: '0.2.7', busy: false, restarting: false })
    server.says = update({ state: 'downloading', requested: true })
    const p = await press()
    expect(sync.view()).toMatchObject({ busy: true, restarting: false })
    await event(update({ state: 'waiting', requested: true, reason: 'An order is being sent.' }))
    expect(sync.restarting).toBe(false)
    await event(update({ state: 'installing', requested: true }))
    expect(sync.restarting).toBe(true)
    await to('offline')
    expect(sync.view()).toMatchObject({ connected: false, version: '0.2.7', restarting: true })
    expect(p.done).toBeUndefined()
    server.says = update({ version: '0.2.8', latest: undefined, state: 'current', last: updated })
    await to('ready')
    expect(p.done).toBe(true)
    expect(sync.view()).toMatchObject({ busy: false, restarting: false, error: undefined })
  })

  it('is not done when the server went back, gave up, failed or refused', async () => {
    const went = start()
    await went.to('ready')
    went.server.says = update({ state: 'installing', requested: true })
    const p = await went.press()
    await went.to('offline')
    went.server.says = update({ last: { ...updated, result: 'went_back', reason: 'It did not answer.' } })
    await went.to('ready')
    expect(p.done).toBe(false)
    expect(went.sync.view()).toMatchObject({ busy: false, restarting: false })

    const gaveUp = start()
    await gaveUp.to('ready')
    gaveUp.server.says = update({ state: 'waiting', requested: true, reason: 'An order is being sent.' })
    const q = await gaveUp.press()
    expect(q.done).toBeUndefined()
    await gaveUp.event(update({ state: 'waiting', reason: 'It waited 10 minutes for an order.' }))
    expect(q.done).toBe(false)
    expect(gaveUp.sync.view().error).toBe('It waited 10 minutes for an order.')

    const failed = start()
    await failed.to('ready')
    failed.server.says = update({ state: 'failed', reason: 'No space.', fix: 'df -h' })
    expect((await failed.press()).done).toBe(false)

    const refused = start()
    await refused.to('ready')
    refused.server.says = new Error('This device may not trade.')
    expect((await refused.press()).done).toBe(false)
    expect(refused.sync.view()).toMatchObject({ busy: false, error: 'This device may not trade.' })
  })

  it('takes neither an earlier result nor an event from before the press for its own', async () => {
    const { sync, server, to, press, event, c } = start()
    server.says = update({ last: updated })
    await to('ready')
    let answer!: (u: ServerUpdate) => void
    c.call.mockImplementationOnce(() => new Promise((r) => (answer = r)))
    const p = await press()
    await event(update({ last: updated }))
    expect(p.done).toBeUndefined()
    answer(update({ state: 'downloading', requested: true, last: updated }))
    await vi.advanceTimersByTimeAsync(0)
    expect(p.done).toBeUndefined()
    expect((await press()).done).toBe(false)
    expect(sync.view().busy).toBe(true)
    await event(update({ state: 'current', last: { ...updated, at: 90 } }))
    expect(p.done).toBe(true)
  })

  it('finds out after the restart when the answer to the press was lost', async () => {
    const { sync, server, to, press, c } = start()
    await to('ready')
    c.call.mockImplementationOnce(async () => {
      c.state = 'offline'
      throw new Error('The connection to the server dropped before it answered.')
    })
    const p = await press()
    await to('offline')
    expect(sync.restarting).toBe(true)
    server.says = update({ state: 'current', last: updated })
    await to('ready')
    expect(p.done).toBe(true)
  })

  it('has it look again once it is back, which it does by itself only later', async () => {
    const { sync, server, to, press, c } = start()
    server.says = update({ latest: undefined, state: 'unknown' })
    await to('ready')
    expect(c.call.mock.calls.map(([m]) => m)).toEqual(['server.updateStatus'])
    server.says = update({ state: 'installing', requested: true })
    const p = await press()
    await to('offline')
    server.says = update({ version: '0.2.8', latest: undefined, state: 'unknown', last: updated })
    await to('ready')
    expect(p.done).toBe(true)
    expect(c.call.mock.calls.at(-1)).toEqual(['server.checkUpdate'])
    expect(sync.view().busy).toBe(false)
  })

  it('gives up on a server that stays away, and is plainly offline then', async () => {
    const { sync, server, to, press } = start()
    await to('ready')
    server.says = update({ state: 'installing', requested: true })
    const p = await press()
    await to('offline')
    await vi.advanceTimersByTimeAsync(1001)
    expect(p.done).toBe(false)
    expect(sync.view()).toMatchObject({ connected: false, restarting: false, busy: false, error: 'The server has not come back.' })
    // late after all
    server.says = update({ state: 'current', last: updated })
    await to('ready')
    expect(sync.view().error).toBeUndefined()
  })

  it('knows a restart that the server made by itself, and an ordinary loss of the connection', async () => {
    const { sync, to, event } = start()
    await to('ready')
    await to('offline')
    expect(sync.restarting).toBe(false)
    await to('ready')
    await event(update({ state: 'installing' }))
    await to('offline')
    expect(sync.restarting).toBe(true)
    await to('ready')
    expect(sync.restarting).toBe(false)
  })

  it('says that a look failed until the next one, and is unsure of the server then', async () => {
    const { sync, server, to } = start()
    server.says = update({ latest: undefined, state: 'unknown' })
    await to('ready')
    server.says = new Error('The server did not answer in time.')
    await sync.check()
    expect(sync.view().lookFailed).toBe('The server did not answer in time.')
    expect(serverUnsure(sync.view())).toBe(true)
    server.says = update({ latest: undefined, state: 'failed', reason: 'GitHub could not be reached.' })
    await sync.check()
    expect(sync.view().lookFailed).toBeUndefined()
    expect(serverUnsure(sync.view())).toBe(true)
    server.says = update({ latest: undefined, state: 'current' })
    await sync.check()
    expect(serverUnsure(sync.view())).toBe(false)
  })

  it('needs to read and to trade, and is not left waiting for what it may not see', async () => {
    const { sync, c, server, to, press } = start()
    await to('ready')
    expect(sync.view().may).toBe(true)
    server.says = update({ state: 'downloading', requested: true })
    const p = await press()
    // it connects anew without it
    await to('offline')
    c.device.permissions = ['trade']
    c.call.mockClear()
    await to('ready')
    await sync.check()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(p.done).toBe(false)
    expect(c.call).not.toHaveBeenCalled()
    expect(sync.view()).toMatchObject({ connected: true, able: true, reads: false, may: false, busy: false, restarting: false, update: undefined })
  })

  it('asks an older server nothing, and forgets all with another server', async () => {
    const old = start([])
    await old.to('ready')
    await old.sync.check()
    expect(old.c.call).not.toHaveBeenCalled()
    expect(old.sync.view()).toMatchObject({ connected: true, able: false, version: '0.2.7' })

    const { sync, server, to, press } = start()
    await to('ready')
    server.says = update({ state: 'installing', requested: true })
    const p = await press()
    sync.reset()
    await vi.advanceTimersByTimeAsync(0)
    expect(p.done).toBe(false)
    expect(sync.view()).toMatchObject({ update: undefined, restarting: false, busy: false })
  })
})

describe('what the box says and offers', () => {
  const both = (server: Partial<ServerHalf> | undefined, app: Partial<Updates['app']> = {}): Updates => ({
    app: { version: '0.2.7', auto: true, step: 'ready', next: '0.2.8', ...app },
    server: server && { connected: true, version: '0.2.7', able: true, reads: true, may: true, restarting: false, busy: false, update: update(), ...server },
    both: false
  })
  const said = (server: Partial<ServerHalf>, app?: Partial<Updates['app']>) => {
    const w = serverWords(both(server, app))
    return [w.is, w.next, w.command].filter(Boolean).join(' | ')
  }

  it('updates what can be updated', () => {
    expect(toUpdate(both({}))).toEqual({ app: true, server: true })
    expect(toUpdate(both(undefined))).toEqual({ app: true, server: false })
    expect(toUpdate(both({ may: false }))).toEqual({ app: true, server: false })
    expect(toUpdate(both({ update: update({ canUpdate: false }) }))).toEqual({ app: true, server: false })
    expect(toUpdate(both({ connected: false }))).toEqual({ app: true, server: false })
    expect(toUpdate(both({ update: update({ latest: undefined, state: 'current' }) }, { step: 'current', next: undefined }))).toEqual({ app: false, server: false })
    expect(toUpdate(both({}, { step: 'failed' }))).toEqual({ app: false, server: true })
    // found, but not downloaded as nobody asked for it
    expect(toUpdate(both({}, { step: 'idle' }))).toEqual({ app: true, server: true })
    expect(toUpdate(both({}, { step: 'idle', next: undefined }))).toEqual({ app: false, server: true })
  })

  it('tells of something newer for either half', () => {
    const none = { step: 'current', next: undefined } as const
    expect(anyNewer(both(undefined, none))).toBe(false)
    expect(anyNewer(both({ update: update({ latest: undefined }) }, none))).toBe(false)
    expect(anyNewer(both({}, none))).toBe(true)
    // what trying again does not mend is told of; what passes by itself is not
    const failed = (fail: UpdateFail) => anyNewer(both(undefined, { ...none, step: 'failed', fail }))
    expect((['offline', 'github', 'space', 'install', 'place', 'rights', 'refused', 'kept'] as const).filter(failed)).toEqual(['place', 'rights', 'refused', 'kept'])
    const old = { able: false, version: '0.2.6', update: undefined }
    expect(anyNewer(both(old, { ...none, server: '0.2.6' }))).toBe(false)
    expect(anyNewer(both(old, { ...none, server: '0.2.10' }))).toBe(true)
    expect(serverNext(both(old, { ...none, server: '0.2.5' }))).toBeUndefined()
  })

  it('has plain words for every state', () => {
    expect(said({})).toBe('Available. | The button below installs it now.')
    expect(said({ update: update({ state: 'unknown' }) })).toBe('Not looked for a newer version yet.')
    expect(said({ version: '0.2.8', update: update({ version: '0.2.8', latest: undefined, state: 'unknown', last: updated }) })).toBe('Updated from 0.2.7.')
    expect(said({ update: update({ latest: undefined, state: 'unknown', last: { ...updated, result: 'went_back', reason: 'It stopped.' } }) })).toMatch(/^0\.2\.8 did not start, so 0\.2\.7 runs again\. It stopped\./)
    expect(said({ update: update({ state: 'current' }) })).toBe('Up to date.')
    expect(said({ update: update({ state: 'downloading', progress: 0.428 }) })).toBe('Downloading… 42%')
    // for days, until the weekend: no error, and not stuck
    const weekend = update({ state: 'waiting', reason: 'It installs by itself this weekend while markets are closed.' })
    expect(serverWords(both({ update: weekend }))).toEqual({ is: 'Ready.', next: 'It installs by itself this weekend while markets are closed. The button below installs it now.' })
    expect(toUpdate(both({ update: weekend })).server).toBe(true)
    expect(said({ update: weekend, may: false })).toMatch(/^Ready\. \| It installs by itself this weekend while markets are closed\. This device may only look/)
    expect(said({ update: update({ state: 'waiting', reason: 'The clock is wrong.', fix: 'Set the clock.' }) })).toBe('Ready. | The clock is wrong. Set the clock. The button below installs it now.')
    expect(said({ update: update({ state: 'waiting', requested: true, reason: 'An order is being sent.' }) })).toBe('Waiting. | An order is being sent.')
    expect(said({ update: update({ state: 'installing' }), restarting: true })).toMatch(/^Updating… \| It restarts and comes back by itself/)
    expect(said({ update: update({ state: 'failed', reason: 'No space.', fix: 'Free up 300 MB.' }) })).toBe('No space. | Free up 300 MB.')
    expect(serverWords(both({ update: update({ canUpdate: false, cannot: 'It was started by hand.', fix: 'tdsrv update, then start it again' }) }))).toEqual({ is: 'It was started by hand.', failed: true, next: 'tdsrv update, then start it again' })
    expect(said({ update: update({ last: { ...updated, result: 'went_back', reason: 'It did not answer.' } }) })).toMatch(/^0\.2\.8 did not start, so 0\.2\.7 runs again\. It did not answer\./)
    expect(said({ update: update({ state: 'failed', reason: 'Version 0.2.8 is not installed by itself, because it failed here before: It stopped.', fix: 'Nothing to do.', last: { ...updated, result: 'went_back', reason: 'It stopped.' } }) })).toBe('0.2.8 did not start, so 0.2.7 runs again. It stopped. | It is not installed by itself again; the next version is.')
    // tried again, it failed for another reason: that is what to act on
    expect(said({ update: update({ state: 'failed', reason: 'The disk is too full to update.', fix: 'Free 300 MB there.', last: { ...updated, result: 'went_back', reason: 'It stopped.' } }) })).toBe('The disk is too full to update. | Free 300 MB there.')
    expect(said({ lookFailed: 'The server did not answer in time.' })).toBe('Could not find out whether there is a newer version. | The server did not answer in time. Try again.')
    expect(said({ reads: false, may: false, update: undefined })).toBe('This device lacks the read permission. | Grant it on the server, or update the server there.')
    expect(said({ update: update({ canUpdate: false, cannot: 'It does not run as a service.', fix: 'tdsrv service install' }) })).toBe('It does not run as a service. | tdsrv service install')
    expect(said({ may: false })).toMatch(/^Available\. \| This device may only look/)
    expect(said({ connected: false })).toBe('Not connected.')
    expect(said({ error: 'It waited 10 minutes.' })).toBe('It waited 10 minutes.')
  })

  it('has a command for a server that cannot update itself yet', () => {
    const old = { able: false, version: '0.2.6', update: undefined }
    expect(serverWords(both(old, { server: '0.2.8' }))).toMatchObject({ is: 'This version cannot update itself yet.', command: expect.any(String) })
    expect(said(old, { server: '0.2.6' })).toBe('Up to date.')
    expect(said(old)).toBe('This version cannot update itself yet.')
    expect(readFileSync(join(__dirname, '../../../README.md'), 'utf8')).toContain('```bash\n' + SERVER_BY_HAND + '\n```')
  })
})

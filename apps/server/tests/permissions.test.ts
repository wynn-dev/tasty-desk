import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { join } from 'node:path'
import type { AgentApproval, OrderRequest } from '@tasty-desk/core/types'
import { CLOSE, type RpcError } from '@tasty-desk/protocol'
import { newClient, pairClient, startServer, waitFor, type Harness, type TestClient } from './helpers'

// A permission change or a revocation always takes effect on live
// connections, whatever else changes the device list at the same time. The
// store poll is off here (one hour) and run by hand, so each race is exact.

const A1 = '5WT00001'
const ALL = ['read', 'preview', 'trade', 'modify', 'admin'] as const
const CLI = join(import.meta.dir, '../src/cli.ts')
const order = (price = 1): OrderRequest => ({
  orderType: 'Limit',
  timeInForce: 'Day',
  price,
  priceEffect: 'Debit',
  legs: [{ instrumentType: 'Equity', symbol: 'AAPL', quantity: 1, action: 'Buy to Open' }]
})

let h: Harness
beforeAll(async () => {
  h = await startServer({ limits: { authPerMinute: 1000, orderActionsPerMinute: 1000 } }, { devicePollMs: 3600_000 })
  await waitFor(() => h.server.session.status.api === 'connected', 10_000, 'simulator brokerage')
})
afterAll(async () => h?.close())

const poll = () => (h.server as unknown as { syncFromStore(): void }).syncFromStore()
const sent = () => h.server.session.sim!.mutations.length
const refused = (p: Promise<unknown>) => p.then(() => 'allowed', (e: RpcError) => e.code)
/** `tdsrv devices ...` in a process of its own, like the owner at a shell. */
function cli(...args: string[]) {
  const r = Bun.spawnSync([process.execPath, CLI, 'devices', ...args, '--yes', '--config', h.configDir])
  if (r.exitCode !== 0) throw new Error(r.stderr.toString())
}
const closeCode = (t: TestClient) => {
  const seen: { code?: number } = {}
  t.client.on('state', (s) => (seen.code = s.closeCode ?? seen.code))
  return seen
}

const lower: [string, (id: string) => void][] = [
  ['in this process', (id) => void h.store.setPermissions(id, ['read', 'preview'])],
  ['by the CLI in another process', (id) => cli('deny', id, 'trade', 'modify', 'admin')]
]
const revoke: [string, (id: string) => void][] = [
  ['in this process', (id) => void h.store.revokeDevice(id)],
  ['by the CLI in another process', (id) => cli('revoke', id)]
]

describe('a change racing a new pairing', () => {
  for (const [how, change] of lower)
    it(`a downgrade ${how} takes admin away and is announced`, async () => {
      const a = await pairClient(h, [...ALL])
      change(a.deviceId)
      const b = await pairClient(h)
      poll()
      expect((await a.client.call('device.me')).permissions).toEqual(['read', 'preview'])
      expect(await refused(a.client.call('devices.list'))).toBe('forbidden')
      await waitFor(() => a.client.device?.permissions.join() === 'read,preview', 2000, 'the device event')
      a.client.close()
      b.client.close()
    })

  for (const [how, change] of revoke)
    it(`a revocation ${how} drops the live connection`, async () => {
      const a = await pairClient(h, [...ALL])
      const seen = closeCode(a)
      change(a.deviceId)
      const b = await pairClient(h)
      poll()
      await waitFor(() => a.client.state === 'failed', 2000, 'the revoked connection to drop')
      expect(seen.code).toBe(CLOSE.revoked)
      b.client.close()
    })

  it('a revocation while the device is signing in never lets it in', async () => {
    const a = await pairClient(h, [...ALL])
    a.client.close()
    // Revoke right after the server read the record, before the signature is verified.
    const real = h.store.device.bind(h.store)
    h.store.device = (id) => {
      const d = real(id)
      if (id === a.deviceId) {
        h.store.device = real
        h.store.revokeDevice(id)
        poll()
      }
      return d
    }
    const again = newClient(h.url, a.signer, a.deviceId)
    const states: string[] = []
    again.on('state', (s) => states.push(s.state))
    again.connect()
    try {
      await waitFor(() => again.state === 'failed' || again.state === 'ready', 3000, 'an answer')
      expect(states).not.toContain('ready')
    } finally {
      h.store.device = real
      again.close()
    }
  })
})

describe('no waiting for the poll: the stored record decides at the moment of the action', () => {
  it('turning read-only off, granting, revoking and the agent token need admin right now', async () => {
    const a = await pairClient(h, [...ALL])
    const b = await pairClient(h)
    await a.client.call('server.setReadOnly', { readOnly: true })
    h.store.setPermissions(a.deviceId, ['read', 'preview'])
    expect(await refused(a.client.call('server.setReadOnly', { readOnly: false }))).toBe('forbidden')
    expect(await refused(a.client.call('devices.grant', { deviceId: a.deviceId, permissions: [...ALL] }))).toBe('forbidden')
    expect(await refused(a.client.call('devices.revoke', { deviceId: b.deviceId }))).toBe('forbidden')
    expect(await refused(a.client.call('agent.update', { patch: { enabled: true } }))).toBe('forbidden')
    expect(await refused(a.client.call('agent.token'))).toBe('forbidden')
    expect(h.server.session.readOnly).toBe(true)
    expect(h.store.device(a.deviceId)?.permissions).toEqual(['read', 'preview'])
    h.store.setKv('readOnly', false)
    a.client.close()
    b.client.close()
  })

  it('a device that just lost trade cannot approve an agent order', async () => {
    const a = await pairClient(h, [...ALL])
    const asked: AgentApproval[] = []
    a.client.on('approval', (x) => asked.push(x))
    const answer = h.server.approvals.request({ title: 'x', lines: [], permission: 'trade', intentId: 'i', accountNumber: A1, operation: 'place' }, 'SIMULATOR')
    const req = await waitFor(() => asked[0], 2000, 'the approval')
    h.store.setPermissions(a.deviceId, ['read', 'preview'])
    expect(await refused(a.client.call('approvals.respond', { id: req.id, approved: true }))).toBe('forbidden')
    poll()
    expect((await answer).approved).toBe(false)
    a.client.close()
  })

  it('without read, account and order events stop at once and market data ends', async () => {
    const a = await pairClient(h, [...ALL])
    const b = await pairClient(h, [...ALL])
    const events: string[] = []
    const seen = closeCode(a)
    let quotes = 0
    a.client.on('intent', (v) => events.push(v.id))
    a.client.on('watchlists', () => events.push('watchlists'))
    a.client.on('userState', () => events.push('userState'))
    a.client.on('quotes', () => quotes++)
    a.client.subscribeQuotes(['AAPL', 'SPY'])
    await waitFor(() => quotes > 0, 5000, 'quotes')
    h.store.setPermissions(a.deviceId, [])
    await b.client.preview({ accountNumber: A1, order: order() })
    await b.client.call('watchlists.set', { lists: [], baseRev: (await b.client.call('watchlists.get')).rev })
    await b.client.call('state.set', { key: 'chart/AAPL', value: { drawings: [] } })
    expect(await refused(a.client.call('device.me'))).toBe('forbidden') // everything sent before this has arrived
    expect(events).toEqual([])
    poll()
    await waitFor(() => seen.code === CLOSE.shutdown, 2000, 'the connection to restart')
    await waitFor(() => a.client.state === 'ready', 5000, 'the reconnect')
    quotes = 0
    await new Promise((r) => setTimeout(r, 500))
    expect(quotes).toBe(0)
    // Given back: the connection restarts again and its subscriptions resume.
    h.store.setPermissions(a.deviceId, ['read'])
    poll()
    await waitFor(() => quotes > 0, 8000, 'quotes again')
    a.client.close()
    b.client.close()
  })
})

describe('an admin change overtaken by a downgrade', () => {
  /** Run `change` right after the server's next check of this device, before it acts. */
  function afterCheck(id: string, change: () => void) {
    const real = h.store.device.bind(h.store)
    h.store.device = (x) => {
      const d = real(x)
      if (x === id) {
        h.store.device = real
        change()
      }
      return d
    }
  }
  const actions: [string, (t: TestClient, other: string) => Promise<unknown>][] = [
    ['granting itself trade', (t) => t.client.call('devices.grant', { deviceId: t.deviceId, permissions: [...ALL] })],
    ['granting another device trade', (t, other) => t.client.call('devices.grant', { deviceId: other, permissions: [...ALL] })],
    ['revoking another device', (t, other) => t.client.call('devices.revoke', { deviceId: other })],
    ['turning agents on', (t) => t.client.call('agent.update', { patch: { enabled: true } })],
    ['regenerating the agent token', (t) => t.client.call('agent.regenerateToken')],
    ['turning read-only off', (t) => t.client.call('server.setReadOnly', { readOnly: false })],
    ['clearing the trade key of another device', (t, other) => t.client.call('devices.clearTradeKey', { deviceId: other })]
  ]
  for (const [how, change] of [...lower, revoke[1]])
    for (const [what, act] of actions)
      it(`${what} is refused after losing admin ${how}`, async () => {
        const a = await pairClient(h, [...ALL])
        const b = await pairClient(h)
        h.store.setTradeKey(b.deviceId, 'its trade key')
        const agent = JSON.stringify([h.store.getKv('agent'), h.store.getSecret('mcp_token')])
        h.store.setKv('readOnly', true)
        try {
          afterCheck(a.deviceId, () => change(a.deviceId))
          expect(await refused(act(a, b.deviceId))).toBe('forbidden')
          expect(h.server.session.readOnly).toBe(true)
        } finally {
          h.store.setKv('readOnly', false)
        }
        expect(h.store.device(a.deviceId)!.permissions.includes('admin') && !h.store.device(a.deviceId)!.revokedAt).toBe(false)
        expect(h.store.device(b.deviceId)).toMatchObject({ permissions: ['read', 'preview'], tradeKeyPublic: 'its trade key' })
        expect(h.store.device(b.deviceId)!.revokedAt).toBeFalsy()
        expect(JSON.stringify([h.store.getKv('agent'), h.store.getSecret('mcp_token')])).toBe(agent)
        a.client.close()
        b.client.close()
      })
})

describe('hearing about a change', () => {
  it('a device just granted trade can still answer what it was asked', async () => {
    const a = await pairClient(h)
    const asked: AgentApproval[] = []
    a.client.on('approval', (x) => asked.push(x))
    h.store.setPermissions(a.deviceId, ['read', 'preview', 'trade'])
    const answer = h.server.approvals.request({ title: 'x', lines: [], permission: 'trade', intentId: 'i', accountNumber: A1, operation: 'place' }, 'SIMULATOR')
    const req = await waitFor(() => asked[0], 2000, 'the approval')
    poll()
    await a.client.call('approvals.respond', { id: req.id, approved: true })
    expect((await answer).approved).toBe(true)
    expect(asked).toHaveLength(1)
    a.client.close()
  })

  it('a device without read is not sent the agent settings', async () => {
    const a = await pairClient(h, ['preview'])
    const seen: string[] = []
    a.client.on('agentStatus', () => seen.push('agentStatus'))
    a.client.on('device', (d) => seen.push(`device ${d.permissions.join()}`))
    h.store.setPermissions(a.deviceId, [])
    poll()
    expect(await refused(a.client.call('agent.status'))).toBe('forbidden')
    expect(seen).toEqual(['device '])
    a.client.close()
  })
})

describe('a database that cannot be read', () => {
  it('allows no action, but alarms still reach the devices', async () => {
    const a = await pairClient(h, [...ALL])
    const alarms: string[] = []
    a.client.on('alarm', (x) => alarms.push(x.message))
    const real = h.store.device.bind(h.store)
    h.store.device = () => {
      throw new Error('disk I/O error')
    }
    try {
      h.server.raiseAlarm({ level: 'critical', message: 'the disk is failing' })
      await waitFor(() => alarms.includes('the disk is failing'), 2000, 'the alarm')
      const before = sent()
      expect(await refused(a.client.prepareCancel({ accountNumber: A1, orderId: '1', clientRequestId: crypto.randomUUID() }))).toBe('internal')
      expect(sent()).toBe(before)
    } finally {
      h.store.device = real
    }
    a.client.close()
  })

  it('sends no account or order data, and no alarm to a device already denied read', async () => {
    const a = await pairClient(h, [...ALL])
    const b = await pairClient(h, [...ALL])
    const snapshot = await a.client.call('account.snapshot', { accountNumber: A1 })
    const seen: string[] = []
    for (const [who, t] of [['a', a], ['b', b]] as const) {
      t.client.on('account', (x) => x.seq === 123456 && seen.push(`${who} account`))
      t.client.on('alarm', (x) => seen.push(`${who} ${x.message}`))
    }
    h.store.setPermissions(a.deviceId, [])
    expect(await refused(a.client.call('device.me'))).toBe('forbidden')
    const real = h.store.device.bind(h.store)
    h.store.device = () => {
      throw new Error('disk I/O error')
    }
    try {
      ;(h.server as unknown as { broadcast(n: 'account', d: unknown): void }).broadcast('account', { ...snapshot, seq: 123456 })
      h.server.raiseAlarm({ level: 'critical', message: 'alarm' })
      // everything sent before these answers has arrived
      expect(await refused(a.client.call('device.me'))).toBe('internal')
      expect(await refused(b.client.call('device.me'))).toBe('internal')
      expect(seen).toEqual(['b alarm'])
    } finally {
      h.store.device = real
    }
    a.client.close()
    b.client.close()
  })
})

describe('an admin change the database could not commit', () => {
  /** Every write runs, and then the commit fails. */
  async function uncommitted(change: () => Promise<unknown>) {
    const { store } = h
    const real = store.exclusive
    store.exclusive = <T>(fn: () => T): T =>
      store.db.transaction((): T => {
        fn()
        throw new Error('disk I/O error')
      }).immediate()
    try {
      await expect(change()).rejects.toThrow(/disk I\/O error/)
    } finally {
      store.exclusive = real
    }
  }

  it('read-only: nobody is told it changed, in either direction', async () => {
    const a = await pairClient(h, ['read', 'admin'])
    const b = await pairClient(h)
    try {
      for (const on of [false, true]) {
        await a.client.call('server.setReadOnly', { readOnly: on })
        await waitFor(() => b.client.status?.readOnly === on, 2000, 'the current mode')
        await uncommitted(() => a.client.call('server.setReadOnly', { readOnly: !on }))
        await b.client.call('device.me') // anything pushed before this answer has arrived
        expect(b.client.status?.readOnly).toBe(on)
        expect(h.server.session.status.readOnly).toBe(on)
        expect(h.server.session.readOnly).toBe(on)
      }
    } finally {
      await a.client.call('server.setReadOnly', { readOnly: false })
      a.client.close()
      b.client.close()
    }
  })

  it('agent access: still on, with the same token, its approvals pending, and nobody told otherwise', async () => {
    const a = await pairClient(h, [...ALL])
    const b = await pairClient(h, ['read', 'preview', 'trade'])
    await a.client.call('agent.update', { patch: { enabled: true } })
    const { token } = await a.client.call('agent.token')
    await b.client.call('device.me')
    const told: boolean[] = []
    b.client.on('agentStatus', (s) => told.push(s.running))
    const list = () =>
      fetch(`${h.url}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
      }).then((r) => r.status)
    let rejected = 0
    const { approvals } = h.server
    const rejectAll = approvals.rejectAll.bind(approvals)
    approvals.rejectAll = () => (rejected++, rejectAll())
    try {
      await uncommitted(() => a.client.call('agent.update', { patch: { enabled: false } }))
      await uncommitted(() => a.client.call('agent.regenerateToken'))
      await b.client.call('device.me')
      expect(told).toEqual([])
      expect(rejected).toBe(0)
      expect((await a.client.call('agent.token')).token).toBe(token)
      expect(await list()).toBe(200)
      // and once it can be stored, both take effect
      await a.client.call('agent.regenerateToken')
      expect(await list()).toBe(401)
      await a.client.call('agent.update', { patch: { enabled: false } })
      expect(await list()).toBe(404)
      expect(rejected).toBe(1)
    } finally {
      approvals.rejectAll = rejectAll
      a.client.close()
      b.client.close()
    }
  })

  it('agent access turned on: no token exists until it is stored', async () => {
    const a = await pairClient(h, [...ALL])
    h.store.deleteSecret('mcp_token')
    try {
      await uncommitted(() => a.client.call('agent.update', { patch: { enabled: true } }))
      expect(h.store.getSecret('mcp_token')).toBeUndefined()
      expect((await a.client.call('agent.status')).tokenHint).toBeUndefined()
    } finally {
      a.client.close()
    }
  })
})

describe('a permission removed between review and send', () => {
  /** Run `change` at the last possible moment: every check passed, the claim is next. */
  function beforeClaim(change: () => void) {
    const intents = h.server.engine.intents
    const real = intents.claim.bind(intents)
    intents.claim = (...args) => {
      intents.claim = real
      change()
      return real(...args)
    }
  }

  for (const [how, change] of [...lower.map(([n, f]) => [`lowered ${n}`, f] as const), ...revoke.map(([n, f]) => [`revoked ${n}`, f] as const)])
    it(`${how}: a place, a change and a cancel at the point of dispatch send nothing`, async () => {
      const owner = await pairClient(h, [...ALL])
      const placed = await owner.client.preview({ accountNumber: A1, order: order() })
      const orderId = (await owner.client.submitIntent({ intentId: placed.id, accountNumber: A1 })).broker!.orderId!
      await waitFor(async () => (await owner.client.call('account.snapshot', { accountNumber: A1 })).orders.find((o) => o.id === orderId && o.status === 'Live'), 5000, 'a live order')

      const actions: ((t: TestClient) => Promise<() => Promise<unknown>>)[] = [
        async (t) => {
          const i = await t.client.preview({ accountNumber: A1, order: order() })
          return () => t.client.submitIntent({ intentId: i.id, accountNumber: A1 })
        },
        async (t) => {
          const i = await t.client.preview({ accountNumber: A1, orderId, operation: 'replace', changes: { orderType: 'Limit', timeInForce: 'Day', price: 2, priceEffect: 'Debit' } })
          return () => t.client.submitIntent({ intentId: i.id, accountNumber: A1 })
        },
        async (t) => {
          const i = await t.client.prepareCancel({ accountNumber: A1, orderId, clientRequestId: crypto.randomUUID() })
          return () => t.client.submitIntent({ intentId: i.id, accountNumber: A1 })
        }
      ]
      for (const prepare of actions) {
        const t = await pairClient(h, [...ALL])
        const send = await prepare(t)
        const before = sent()
        beforeClaim(() => change(t.deviceId))
        expect(await refused(send())).toBe('forbidden')
        expect(sent()).toBe(before)
        t.client.close()
      }
      owner.client.close()
    }, 30_000)
})

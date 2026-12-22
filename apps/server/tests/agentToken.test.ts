import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { join } from 'node:path'
import { pairClient, startServer, waitFor, type Harness, type TestClient } from './helpers'

// Revoking a device does not change the agent token it could have copied. The
// owner is told so, in the CLI and in the app's Agents dialog (agentStatus),
// and the token changes only when the owner asks for it.

const CLI = join(import.meta.dir, '../src/cli.ts')

let h: Harness
let owner: TestClient
beforeAll(async () => {
  h = await startServer({ limits: { authPerMinute: 1000, orderActionsPerMinute: 1000 } }, { devicePollMs: 50 })
  owner = await pairClient(h, ['read', 'preview', 'admin'])
})
afterAll(async () => {
  owner?.client.close()
  await h?.close()
})

function revoke(id: string, ...flags: string[]) {
  const r = Bun.spawnSync([process.execPath, CLI, 'devices', 'revoke', id, ...flags, '--config', h.configDir])
  if (r.exitCode !== 0) throw new Error(r.stderr.toString())
  return r.stdout.toString()
}
const token = async () => (await owner.client.call('agent.token')).token
const mayKnow = async () => ((await owner.client.call('agent.status')).tokenMayBeKnownTo ?? []).map((d) => d.id)

describe('revoking a device that could have copied the agent token', () => {
  it('says nothing while there is no token', async () => {
    const d = await pairClient(h, ['read', 'admin'])
    expect(revoke(d.deviceId, '--yes')).not.toMatch(/token/)
    expect(await mayKnow()).toEqual([])
    d.client.close()
  })

  it('an admin device: the CLI and the app say so, and the token stays', async () => {
    await owner.client.call('agent.update', { patch: { enabled: true } })
    const before = await token()
    expect(await mayKnow()).toEqual([])
    const d = await pairClient(h, ['read', 'admin'])
    let pushed: string[] | undefined
    owner.client.on('agentStatus', (s) => (pushed = s.tokenMayBeKnownTo?.map((x) => x.id)))
    const said = revoke(d.deviceId, '--yes')
    expect(said).toMatch(/Revoked/)
    expect(said).toMatch(/may (still )?know the agent token/)
    expect(said).toMatch(/--regenerate-agent-token/)
    expect(said).not.toContain(before)
    // the open dialog hears it without asking
    await waitFor(() => pushed?.includes(d.deviceId) === true, 3000, 'the pushed agent status')
    expect(await mayKnow()).toEqual([d.deviceId])
    expect(await token()).toBe(before)
    d.client.close()
  })

  it('asked for, the CLI makes a new token: the old one stops working on the running server', async () => {
    const before = await token()
    const [known] = await mayKnow()
    const mcp = (t: string) => fetch(`${h.url}/mcp`, { method: 'POST', headers: { authorization: `Bearer ${t}`, 'content-type': 'application/json' }, body: '{}' }).then((r) => r.status)
    expect(await mcp(before)).not.toBe(401)
    let hint: string | undefined
    owner.client.on('agentStatus', (s) => (hint = s.tokenHint))
    // it was revoked already; the offer still stands
    expect(revoke(known, '--regenerate-agent-token')).toMatch(/new agent token/i)
    expect(await mcp(before)).toBe(401)
    const after = await token()
    expect(after).not.toBe(before)
    await waitFor(() => hint === after.slice(-4), 3000, 'the new token hint')
    expect(await mayKnow()).toEqual([])
  })

  it('a device that never had admin cannot know it', async () => {
    const d = await pairClient(h, ['read', 'preview', 'trade', 'modify'])
    expect(revoke(d.deviceId, '--yes')).not.toMatch(/agent token/)
    expect(await mayKnow()).toEqual([])
    d.client.close()
  })

  it('a device that copied it and lost admin before it was revoked may know it', async () => {
    const d = await pairClient(h, ['read', 'admin'])
    await d.client.call('agent.token')
    h.store.setPermissions(d.deviceId, ['read'])
    expect(revoke(d.deviceId, '--yes')).toMatch(/agent token/)
    expect(await mayKnow()).toEqual([d.deviceId])
    await owner.client.call('agent.regenerateToken')
    expect(await mayKnow()).toEqual([])
    d.client.close()
  })

  it('notice survives routine audit pruning until regeneration', async () => {
    const [early, late] = [await pairClient(h, ['read', 'admin']), await pairClient(h, ['read', 'admin'])]
    for (const d of [early, late]) {
      await d.client.call('agent.token')
      h.store.setPermissions(d.deviceId, ['read'])
    }
    revoke(early.deviceId, '--yes')
    // more than a year later, the reveals are gone from the audit log
    h.store.db.exec("UPDATE audit SET time = '2020-01-01T00:00:00.000Z' WHERE action = 'agent.token'")
    h.store.pruneAudit()
    expect(h.store.db.query("SELECT 1 FROM audit WHERE action = 'agent.token'").all()).toEqual([])
    expect(await mayKnow()).toEqual([early.deviceId])
    expect(revoke(late.deviceId, '--yes')).toMatch(/agent token/)
    expect((await mayKnow()).sort()).toEqual([early.deviceId, late.deviceId].sort())
    await owner.client.call('agent.regenerateToken')
    expect(await mayKnow()).toEqual([])
    early.client.close()
    late.client.close()
  })

  it('reveals from before the upgrade are taken over from the audit log', async () => {
    const d = await pairClient(h, ['read', 'admin'])
    await d.client.call('agent.token')
    h.store.setPermissions(d.deviceId, ['read'])
    h.store.db.exec("DELETE FROM kv WHERE key = 'agent_token_seen'") // what an older version left
    // opening the database again (here by the CLI) brings them over
    expect(revoke(d.deviceId, '--yes')).toMatch(/agent token/)
    h.store.db.exec("DELETE FROM audit WHERE action = 'agent.token'")
    expect(await mayKnow()).toEqual([d.deviceId])
    await owner.client.call('agent.regenerateToken')
    d.client.close()
  })
})

describe('a device that loses admin while its request waits for the write lock', () => {
  /** The next write lock is only granted after the device's admin was taken away. */
  function loseAdminAtLock(deviceId: string) {
    const exclusive = h.store.exclusive
    h.store.exclusive = (fn) => {
      h.store.exclusive = exclusive
      h.store.setPermissions(deviceId, ['read'])
      return h.store.exclusive(fn)
    }
  }

  it.each([
    ['agent.token', undefined],
    ['agent.regenerateToken', undefined],
    ['agent.update', { patch: { maxActionsPerMinute: 59 } }]
  ] as const)('%s is refused, and nothing is revealed, recorded or changed', async (method, params) => {
    await owner.client.call('agent.update', { patch: { enabled: true, maxActionsPerMinute: 5 } })
    const before = await token()
    const d = await pairClient(h, ['read', 'admin'])
    loseAdminAtLock(d.deviceId)
    const got = await (d.client.call as (m: string, p?: unknown) => Promise<unknown>)(method, params).then(
      () => 'ok',
      (e) => e.code
    )
    expect(h.store.device(d.deviceId)!.permissions).toEqual(['read'])
    expect(got).toBe('forbidden')
    expect(await token()).toBe(before)
    expect((await owner.client.call('agent.status')).settings.maxActionsPerMinute).toBe(5)
    expect(h.store.db.query('SELECT 1 FROM audit WHERE action = ? AND device_id = ?').all(method, d.deviceId)).toEqual([])
    revoke(d.deviceId, '--yes')
    expect(await mayKnow()).not.toContain(d.deviceId)
    d.client.close()
  })
})

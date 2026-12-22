import { ChartEngine, type Drawing } from '@tasty-desk/charts'
import { chartStateKey } from '@tasty-desk/core/symbols'
import { generateDeviceKey, softwareSigner, TastyDeskClient } from '@tasty-desk/protocol'
import { expect, it, vi } from 'vitest'
import { startSimServer } from '../../desktop/scripts/sim-server.mjs'
import { UserStateSync } from '../../desktop/src/main/userState'
import { getClient, pair } from '../lib/conn'
import { bindDrawings } from '../lib/drawings'

// Only the native phone services are absent. Both apps pair over WebSocket.
vi.mock('one', () => {
  const disk = new Map<string, string>()
  return { One: { Storage: { getItem: disk.get.bind(disk), setItem: disk.set.bind(disk), removeItem: disk.delete.bind(disk) } } }
})
vi.mock('one/values', () => ({ Values: { value: () => ({ get: () => 0, set() {} }) } }))
vi.mock('../lib/keys', () => ({ DeskKeys: null }))
vi.mock('../lib/lock', () => ({ assertUnlocked() {}, drawLock() {} }))

const line = (id: string): Drawing => ({ id, type: 'hline', points: [{ time: 1700000000, price: 100 }] })
const key = chartStateKey('BRK/B')
const poll = <T>(read: () => T) => expect.poll(read, { timeout: 5000 })
const look = { v: 1, seriesType: 'line', priceMode: 'log', showVolume: false, indicators: [{ type: 'rsi' }], panes: [3, 1], future: { keep: [1, null] } }

it('shares lines, offline edits and deletes across the desktop and phone without changing the chart settings', async () => {
  const server = await startSimServer()
  const keys = await generateDeviceKey()
  const signer = await softwareSigner(keys.privateKeyPkcs8, keys.publicKey)
  const desktop = new TastyDeskClient({ url: server.url, signer, client: { name: 'Desktop', version: '1', platform: 'mac' } })
  try {
    await desktop.pair(server.pair('read').code, 'Desktop')
    await pair({ link: server.pair('read').link, name: 'Phone' })
    let sync = new UserStateSync({ entries: [], pending: [] }, () => {}, () => {})
    sync.attach(desktop)
    const phone = new ChartEngine({ symbol: 'brk.b', interval: '1m' })
    const bound = bindDrawings(phone, 'brk.b', (why) => { throw new Error(why) })
    phone.on({ onDrawingsChange: bound.save })
    const saved = () => sync.all().find((e) => e.key === key)?.value
    sync.set(key, { ...look, drawings: [line('desk')] })
    await poll(() => phone.getDrawings()).toEqual([line('desk')])
    phone.addDrawing(line('phone'))
    await poll(saved).toEqual({ ...look, drawings: [line('desk'), line('phone')] })

    desktop.close()
    sync.set(key, { ...look, drawings: [line('desk'), line('phone'), line('offline')] })
    phone.removeDrawing('desk')
    phone.addDrawing(line('online'))
    const expected = [line('phone'), line('online')]
    await poll(async () => (await getClient()!.call('state.get', { keys: [key] })).entries[0]?.value).toEqual({ ...look, drawings: expected })
    // A restart while offline has to keep the original list as well as the edit.
    sync.detach()
    sync = new UserStateSync({ entries: sync.all(), pending: sync.pendingKeys(), chartBases: sync.chartBases() }, () => {}, () => {})
    sync.attach(desktop)
    desktop.connect()
    expected.push(line('offline'))
    await poll(() => phone.getDrawings()).toEqual(expected)
    expect(saved()).toEqual({ ...look, drawings: expected })
    await poll(() => sync.pendingKeys()).toEqual([])

    // Reverse the offline case. The desktop removes a line and changes scale.
    getClient()!.close()
    phone.addDrawing(line('away'))
    const updated = { ...look, priceMode: 'percent', drawings: [line('online'), line('offline'), line('new')] }
    sync.set(key, updated)
    await poll(() => sync.pendingKeys()).toEqual([])
    getClient()!.connect()
    const drawings = [...updated.drawings, line('away')]
    await poll(saved).toEqual({ ...updated, drawings })
    expect(phone.getDrawings()).toEqual(drawings)
    // A window may still show the old chart when main has already heard from the phone.
    sync.set(key, { ...updated, drawings: [...updated.drawings, line('window')] }, 1, updated)
    await poll(() => phone.getDrawings()).toEqual([...drawings, line('window')])
    bound.stop()
  } finally {
    getClient()?.close()
    desktop.close()
    await server.stop()
  }
}, 20000)

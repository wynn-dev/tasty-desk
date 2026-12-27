import type { PriceAlert } from '@tasty-desk/core/types'
import { expect, it, vi } from 'vitest'
import { startSimServer } from '../../desktop/scripts/sim-server.mjs'
import { alerts, alertsLocked, alertsOn, alertsToShow, moveAlert, reachedAlerts, reachedWords, removeAlerts, setAlert } from '../lib/alerts'
import { conn, getClient, pair } from '../lib/conn'

// Only the native phone services are absent.
vi.mock('one', () => {
  const disk = new Map<string, string>()
  return { One: { Storage: { getItem: disk.get.bind(disk), setItem: disk.set.bind(disk), removeItem: disk.delete.bind(disk) } } }
})
vi.mock('one/values', () => ({ Values: { value: () => ({ get: () => 0, set() {} }) } }))
vi.mock('../lib/keys', () => ({ DeskKeys: null }))
vi.mock('../lib/lock', () => ({ assertUnlocked() {}, drawLock() {} }))

const SPY = { symbol: 'SPY', instrumentType: 'Equity', streamerSymbol: 'SPY' } as const
const poll = <T>(read: () => T) => expect.poll(read, { timeout: 8000 })

it('sets, moves and removes an alert on the server, and says once what was reached', async () => {
  const server = await startSimServer()
  try {
    await expect(setAlert(SPY, 1)).rejects.toThrow('Offline')
    await pair({ link: server.pair('read').link, name: 'Phone' })
    await poll(() => alertsLocked(conn.get())).toBe(null)
    await poll(() => conn.get().status?.marketData).toBe('connected')
    const a = await setAlert(SPY, 9000)
    expect(a.side).toBe('above')
    await poll(() => alerts.get().map((x) => x.price)).toEqual([9000])
    await moveAlert(a.id, 9100)
    await poll(() => alertsOn(alerts.get(), SPY).map((x) => x.price)).toEqual([9100])
    // the server's own words
    await expect(setAlert(SPY, a.from.price * 0)).rejects.toThrow('That is not a price.')
    await removeAlerts([a.id])
    await poll(() => alerts.get()).toEqual([])
    // the simulator's next trades cross some of these, whichever way they go; one it stands at by now is refused
    const tried = await Promise.allSettled([0.3, 0.1, 0.02, -0.02, -0.1, -0.3].map((d) => setAlert(SPY, Number((a.from.price + d).toFixed(2)))))
    const near = tried.flatMap((x) => (x.status === 'fulfilled' ? [x.value] : []))
    await poll(() => reachedAlerts.get().length).toBeGreaterThan(0)
    await removeAlerts(alerts.get().filter((x) => !x.reached).map((x) => x.id))
    await poll(() => alerts.get().length > 0 && alerts.get().every((x) => x.reached)).toBe(true)
    const said = reachedAlerts.get().map((x) => x.id)
    expect(near.map((x) => x.id)).toEqual(expect.arrayContaining(said))
    expect(reachedWords(near[0]!)).toBe(`SPY reached ${near[0]!.price.toFixed(2)}`)
    const kept = alerts.get().map((x) => x.id)
    // read again after a reconnect: not said again
    getClient()!.close()
    getClient()!.connect()
    await poll(() => conn.get().state).toBe('ready')
    await poll(() => alerts.get().map((x) => x.id)).toEqual(kept)
    expect(reachedAlerts.get().map((x) => x.id)).toEqual(said)
  } finally {
    getClient()?.close()
    await server.stop()
  }
}, 40_000)

it('keeps a line for the ones that wait, and for the rest of the day for one that was reached', () => {
  const now = new Date(2026, 11, 28, 15).getTime()
  const alert = (id: string, price: number, at?: number) => ({ ...SPY, id, price, reached: at === undefined ? undefined : { price, at } }) as PriceAlert
  const list = [alert('low', 1), alert('high', 3), alert('today', 2, now - 3600_000), alert('yesterday', 4, now - 86400_000)]
  expect(alertsToShow(list, now).map((a) => a.id)).toEqual(['low', 'high', 'today'])
  expect(alertsOn(list, SPY, now).map((a) => a.id)).toEqual(['high', 'today', 'low'])
  expect(alertsOn(list, { streamerSymbol: 'QQQ' }, now)).toEqual([])
})

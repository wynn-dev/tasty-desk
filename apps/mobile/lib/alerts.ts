// Price alerts: the server watches the prices and says what was reached. This
// keeps its list, passes changes on, and says once what was reached while the
// phone looks or was away. An alert is no order and can send none.
import { nameOf } from '@tasty-desk/core/symbols'
import type { Instrument, PriceAlert } from '@tasty-desk/core/types'
import { ERR, RpcError, type TastyDeskClient } from '@tasty-desk/protocol'
import { call, clientRef, conn, getClient, onServer, type Conn } from './conn'
import { px } from './format'
import { readJson, writeJson } from './persist'
import { createStore, useStore } from './store'

/** Every alert the server keeps: those that wait, and the last that were reached. Offline, as last heard. */
export const alerts = createStore<readonly PriceAlert[]>([])
export const useAlerts = () => useStore(alerts)

/** What was reached and not looked at yet, the newest first: for a notice. `seenAlert` takes one away. */
export const reachedAlerts = createStore<readonly PriceAlert[]>([])
export const seenAlert = (id: string) => reachedAlerts.set((l) => l.filter((a) => a.id !== id))

/** Why none can be set, moved or removed now, if so. */
export function alertsLocked(c: Pick<Conn, 'state' | 'features'>): string | null {
  if (c.state !== 'ready') return 'Offline'
  if (!c.features.includes('alerts')) return 'This server has no price alerts. Update it to use them.'
  return null
}
export const useAlertsLocked = () => useStore(conn, alertsLocked)

const dayOf = (at: number) => new Date(at).toDateString()
/** The ones worth a line on a chart or in a list: waiting, or reached today. */
export const alertsToShow = (list: readonly PriceAlert[], now = Date.now()) => list.filter((a) => !a.reached || dayOf(a.reached.at) === dayOf(now))
/** Of one instrument, the highest price first. */
export const alertsOn = (list: readonly PriceAlert[], inst: Pick<Instrument, 'streamerSymbol'>, now = Date.now()) =>
  alertsToShow(list, now)
    .filter((a) => a.streamerSymbol === inst.streamerSymbol)
    .sort((a, b) => b.price - a.price)
/** "NVDA reached 190.00" */
export const reachedWords = (a: PriceAlert) => `${nameOf(a.symbol, a.instrumentType)} reached ${px(a.price)}`

/** Set at once. Throws the reason, in the server's words, when it was not. */
export const setAlert = (inst: Pick<Instrument, 'symbol' | 'instrumentType' | 'streamerSymbol'>, price: number): Promise<PriceAlert> =>
  ask(async () => {
    const a = await call('alerts.add', { symbol: inst.symbol, instrumentType: inst.instrumentType, streamerSymbol: inst.streamerSymbol, price })
    alerts.set((l) => (l.some((x) => x.id === a.id) ? l : [...l, a]))
    return a
  })
export const moveAlert = (id: string, price: number): Promise<PriceAlert> =>
  ask(async () => {
    const a = await call('alerts.move', { id, price })
    alerts.set((l) => l.map((x) => (x.id === id ? a : x)))
    return a
  })
export const removeAlerts = (ids: string[]): Promise<void> =>
  ask(async () => {
    await call('alerts.remove', { ids })
    alerts.set((l) => l.filter((a) => !ids.includes(a.id)))
  })

async function ask<T>(act: () => Promise<T>): Promise<T> {
  const why = alertsLocked(conn.get())
  if (why) throw new Error(why)
  try {
    return await act()
  } catch (e) {
    const code = e instanceof RpcError ? e.code : undefined
    if (code !== ERR.connectionLost && code !== ERR.timeout) throw e
    // it may have been done: the list as read next says so
    void read()
    throw new Error('The server did not answer. This change may not be saved.')
  }
}

// ------------------------------------------------------------------ what the server says

const told = () => `td.alerts.${getClient()?.server?.id ?? conn.get().pairing?.serverId ?? 'none'}`

function take(list: readonly PriceAlert[]) {
  alerts.set(list)
  // up to which one it was told, by the server's own time; a server met for the first time has nothing new to say
  const key = told()
  const since = readJson<number>(key)
  const last = Math.max(since ?? 0, ...list.map((a) => a.reached?.at ?? 0))
  if (last !== since) writeJson(key, last)
  const fresh = since === undefined || since === null ? [] : list.filter((a) => a.reached && a.reached.at > since)
  if (fresh.length) reachedAlerts.set((l) => [...fresh.sort((a, b) => b.reached!.at - a.reached!.at), ...l].slice(0, 20))
}

async function read() {
  const c = getClient()
  if (!c || alertsLocked(conn.get())) return
  try {
    const { alerts: list } = await call('alerts.list')
    if (c === getClient()) take(list)
  } catch (e) {
    console.warn('alerts', e)
    if (c === getClient() && c.state === 'ready') setTimeout(() => void read(), 5000)
  }
}

let heard: TastyDeskClient | null = null
function listen() {
  const c = getClient()
  if (!c || c === heard) return
  heard = c
  c.on('alerts', (l) => c === getClient() && take(l.alerts))
}
clientRef.subscribe(listen)
onServer('ready', () => {
  listen()
  void read()
})
onServer('left', () => {
  alerts.set([])
  reachedAlerts.set([])
})

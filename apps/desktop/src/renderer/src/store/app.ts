import { useSyncExternalStore } from 'react'
import type { BootState, Freshness, LockState } from '@shared/desktop'
import type { AccountSnapshot, AgentStatus, ConnectionStatus, Instrument, LinkColor, LinkState, OrderIntent, ServerAlarm, Settings, StagedOrder } from '@shared/types'
import { tasty } from '../api'
import { resubscribeAll, seedQuotes } from './quotes'
import { initUserState } from './userState'

/** Minimal observable value for app-wide state. */
class Box<T> {
  private ls = new Set<() => void>()
  constructor(private v: T) {}
  get = () => this.v
  set(v: T) {
    this.v = v
    for (const l of this.ls) l()
  }
  subscribe = (l: () => void) => {
    this.ls.add(l)
    return () => this.ls.delete(l)
  }
  use(): T {
    return useSyncExternalStore(this.subscribe, this.get)
  }
}

export const statusBox = new Box<ConnectionStatus | null>(null)
export const settingsBox = new Box<Settings | null>(null)
export const accountBox = new Box<AccountSnapshot>({ accounts: [], positions: [], orders: [] })
export const linkBox = new Box<LinkState>({})
export const agentBox = new Box<AgentStatus | null>(null)
export const lockBox = new Box<LockState | null>(null)
export const freshnessBox = new Box<Freshness>({ live: false })
/** order intents by id (this device's, other devices' and agents'), kept fresh by server events */
export const intentsBox = new Box<Map<string, OrderIntent>>(new Map())
/** server alarms the owner has not dismissed */
export const alarmsBox = new Box<ServerAlarm[]>([])

export function putIntent(i: OrderIntent) {
  const cur = intentsBox.get().get(i.id)
  if (cur && cur.updatedAt > i.updatedAt) return
  const m = new Map(intentsBox.get())
  m.set(i.id, i)
  intentsBox.set(m)
}

export function dismissAlarm(a: ServerAlarm) {
  alarmsBox.set(alarmsBox.get().filter((x) => x !== a))
}

const stageListeners = new Set<(o: StagedOrder & { origin?: number }) => void>()
export function onStage(cb: (o: StagedOrder & { origin?: number }) => void) {
  stageListeners.add(cb)
  return () => {
    stageListeners.delete(cb)
  }
}

let hooks = false
/** e2e builds: panels expose handles for the tests. */
export const testHooks = () => hooks

let lastSession = 0
let serverWasUp = false
/**
 * Listen first, then seed everything from the boot payload (one IPC round
 * trip). Events that raced the payload are older than it, so it wins.
 */
export function initAppStores(boot: BootState) {
  tasty.on('status', (s) => {
    // Agent settings come from the server: refresh them whenever the link comes up.
    const up = s.server?.state === 'connected'
    if (up && !serverWasUp) void tasty.agentStatus().then((a) => agentBox.set(a), () => {})
    serverWasUp = up
    if (lastSession && s.sessionId !== lastSession) {
      resubscribeAll()
      void tasty.accountSnapshot().then((a) => accountBox.set(a))
    }
    lastSession = s.sessionId
    statusBox.set(s)
  })
  tasty.on('settings', (s) => settingsBox.set(s))
  tasty.on('account', (a) => accountBox.set(a))
  tasty.on('link', (l) => linkBox.set({ ...l }))
  tasty.on('stage', (o) => stageListeners.forEach((cb) => cb(o)))
  tasty.on('agentStatus', (a) => agentBox.set(a))
  tasty.on('intent', (i) => putIntent(i))
  tasty.on('alarm', (a) => alarmsBox.set([...alarmsBox.get(), a].slice(-20)))
  tasty.on('lock', (l) => lockBox.set(l))
  tasty.on('freshness', (f) => freshnessBox.set(f))
  const { status } = boot
  hooks = boot.testHooks
  lastSession = status.sessionId
  serverWasUp = status.server?.state === 'connected'
  statusBox.set(status)
  settingsBox.set(boot.settings)
  accountBox.set(boot.account)
  linkBox.set({ ...boot.link })
  lockBox.set(boot.lock)
  freshnessBox.set(boot.freshness)
  if (boot.agent) agentBox.set(boot.agent)
  seedQuotes(boot.quotes)
  initUserState(boot.userState)
  // Defer secondary IPC fetches until after the first painted frame.
  setTimeout(() => {
    void tasty.intents().then((list) => {
      for (const i of list) putIntent(i)
    }, () => {})
    if (!boot.agent && !agentBox.get()) void tasty.agentStatus().then((a) => !agentBox.get() && agentBox.set(a), () => {})
  }, 0)
}

export const useStatus = () => statusBox.use()
export const useSettings = () => settingsBox.use()
export const useAccount = () => accountBox.use()
export const useAgent = () => agentBox.use()
export const useLock = () => lockBox.use()
export const useFreshness = () => freshnessBox.use()
export const useIntents = () => intentsBox.use()
export const useAlarms = () => alarmsBox.use()

export function useLinked(color: LinkColor): Instrument | undefined {
  const l = linkBox.use()
  return color === 'none' ? undefined : l[color]
}

export function setLinked(color: LinkColor, inst: Instrument) {
  if (color === 'none') return
  linkBox.set({ ...linkBox.get(), [color]: inst })
  tasty.setLink(color, inst)
}

export function positionQty(symbol: string): number {
  return accountBox.get().positions.find((p) => p.symbol === symbol)?.quantity ?? 0
}

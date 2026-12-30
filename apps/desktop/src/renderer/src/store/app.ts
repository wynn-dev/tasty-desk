import { useEffect, useLayoutEffect, useMemo, useRef } from 'react'
import { workingOrders } from '@tasty-desk/core/replaced'
import type { AlertsView } from '@shared/alerts'
import type { AgentChange, Freshness, LockState, NewsState, OrdersToShow } from '@shared/desktop'
import type { AccountSnapshot, AgentStatus, ConnectionStatus, DevicePermission, Instrument, LinkColor, LinkState, Order, OrderIntent, ServerAlarm, Settings, StagedOrder } from '@shared/types'
import type { LinkUpdate } from '@shared/ipc'
import type { OrderResult } from '@shared/results'
import type { Updates } from '@shared/update'
import type { WatchlistsView } from '@shared/watchlists'
import { tasty } from '../api'
import { showLook } from '../look'
import { playNewsSound } from '../sound'
import { Box } from './box'
import { keepUnchanged } from './keep'
import { resubscribeAll, seedQuotes } from './quotes'
import { applyUserState } from './userState'

export const statusBox = new Box<ConnectionStatus | null>(null)
export const settingsBox = new Box<Settings | null>(null)
export const accountBox = new Box<AccountSnapshot>({ accounts: [], positions: [], orders: [] })
export const linkBox = new Box<LinkState>({})
/** Agent access as the server last said it is; null while that is unknown: not connected, or not heard yet. */
export const agentBox = new Box<AgentStatus | null>(null)
/** Changes to it that the server has not confirmed yet. */
export const agentEdits = new Box<AgentChange[]>([])
export const lockBox = new Box<LockState | null>(null)
export const windowVisibleBox = new Box(true)
export const freshnessBox = new Box<Freshness>({ live: false })
export const unsavedBox = new Box(false)
export const updatesBox = new Box<Updates | null>(null)
export const watchlistsBox = new Box<WatchlistsView>({ lists: [] })
/** price alerts, kept and watched by the server */
export const alertsBox = new Box<AlertsView>({ alerts: [] })
/** order intents by id (this device's, other devices' and agents'), kept fresh by server events */
export const intentsBox = new Box<Map<string, OrderIntent>>(new Map())
/** what came of everything sent from this app (main keeps it) */
export const resultsBox = new Box<OrderResult[]>([])
/** fills, rejections and ends told and not clicked yet */
export const newsBox = new Box<NewsState>({ items: [], muted: false })
/** the orders one Orders panel of this window is to bring into view */
export const showOrdersBox = new Box<(OrdersToShow & { panelId: string }) | null>(null)
/** results a ticket or a cancel dialog is showing by itself, by id */
const heldBox = new Box<readonly string[][]>([])
/** sends that are being tried again and can still be given up, by intent id */
const waitingBox = new Box<string[]>([])
/** server alarms the owner has not dismissed */
export const alarmsBox = new Box<ServerAlarm[]>([])

export function putIntent(i: OrderIntent) {
  const cur = intentsBox.get().get(i.id)
  if (cur && cur.updatedAt > i.updatedAt) return
  const m = new Map(intentsBox.get())
  m.set(i.id, i)
  intentsBox.set(m)
}

const putAccount = (a: AccountSnapshot) => accountBox.set(keepUnchanged(accountBox.get(), a))

/** A list that did not change stays the same object, so its panels do not redraw. */
function putWatchlists(v: WatchlistsView) {
  const before = new Map(watchlistsBox.get().lists.map((l) => [JSON.stringify(l), l]))
  watchlistsBox.set({ ...v, lists: v.lists.map((l) => before.get(JSON.stringify(l)) ?? l) })
}

export function dismissAlarm(a: ServerAlarm) {
  alarmsBox.set(alarmsBox.get().filter((x) => x !== a))
}

type StageListener = (o: StagedOrder & { origin?: number }) => boolean
const stageListeners = new Set<StageListener>()
/** `cb` returns whether its ticket took the order. */
export function onStage(cb: StageListener) {
  stageListeners.add(cb)
  return () => {
    stageListeners.delete(cb)
  }
}

let staging: { id: string; timer: ReturnType<typeof setTimeout>; done: (taken: boolean) => void } | null = null
/**
 * Stage an order and learn whether a ticket, in any window, took it. Nobody
 * answers when none is there, so `false` comes after a short wait; a ticket
 * that answers later still corrects it with `true`.
 */
export function stageOrder(order: StagedOrder, done: (taken: boolean) => void) {
  if (staging) clearTimeout(staging.timer)
  const id = crypto.randomUUID()
  staging = { id, done, timer: setTimeout(() => done(false), 400) }
  tasty.stage({ ...order, id })
}

let hooks = false
/** e2e builds: panels expose handles for the tests. */
export const testHooks = () => hooks

let lastSession = 0
let serverWasUp = false

let agentRead = 0
/** Ask the server for the agent settings: unknown (null) while it does not answer. A newer read, or a push meanwhile, takes precedence. */
export async function refreshAgent() {
  const read = ++agentRead
  const before = agentBox.get()
  const status = await tasty.agentStatus().catch(() => null)
  if (read === agentRead && agentBox.get() === before) agentBox.set(status)
}

/** The change is in `agentEdits` until it is known what the server made of it; what is shown as set stays what the server has. */
export async function updateAgent(patch: AgentChange) {
  const before = agentBox.get()
  agentEdits.set([...agentEdits.get(), patch])
  try {
    const next = await tasty.updateAgent(patch)
    const now = agentBox.get()
    // The server also pushes changes, and a push may be newer than this answer: where they differ, ask.
    if (now === before) agentBox.set(next)
    else if (now?.settingsVersion !== next.settingsVersion) await refreshAgent()
  } catch (e) {
    // Without an answer it may have been made all the same.
    await refreshAgent()
    throw e
  } finally {
    agentEdits.set(agentEdits.get().filter((x) => x !== patch))
  }
}

export async function initAppStores() {
  // Subscribe before requesting the snapshot. Replay updates received while
  // the reply is in flight before rendering the first frame.
  let pending: (() => void)[] | null = []
  const afterSnapshot = <T>(apply: (value: T) => void) => (value: T) => {
    if (pending) pending.push(() => apply(value))
    else apply(value)
  }

  const onStatus = (s: ConnectionStatus) => {
    // Agent settings come from the server: refresh them whenever the link comes up.
    const up = s.server?.state === 'connected'
    if (up && !serverWasUp) void refreshAgent()
    // Another device may change them while we are away: a read still under way is of before.
    if (!up) {
      agentRead++
      agentBox.set(null)
    }
    serverWasUp = up
    if (lastSession && s.sessionId !== lastSession) {
      resubscribeAll()
      void tasty.accountSnapshot().then(putAccount)
    }
    lastSession = s.sessionId
    statusBox.set(s)
  }
  tasty.on('status', afterSnapshot(onStatus))
  tasty.on('settings', afterSnapshot((s) => settingsBox.set(s)))
  tasty.on('look', afterSnapshot(showLook))
  tasty.on('account', afterSnapshot(putAccount))
  tasty.on('link', afterSnapshot(takeLinks))
  tasty.on('stage', (o) => {
    const taken = [...stageListeners].map((cb) => cb(o)).includes(true)
    if (taken && o.id) tasty.stageTaken(o.id)
  })
  tasty.on('stageTaken', (id) => {
    if (staging?.id !== id) return
    clearTimeout(staging.timer)
    staging.done(true)
    staging = null
  })
  tasty.on('agentStatus', afterSnapshot((s) => agentBox.set(s)))
  tasty.on('intent', (i) => putIntent(i))
  tasty.on('results', afterSnapshot((r) => resultsBox.set(r)))
  tasty.on('news', afterSnapshot((n) => newsBox.set(n)))
  tasty.on('newsSound', playNewsSound)
  tasty.on('waiting', (ids) => waitingBox.set(ids))
  tasty.on('linkPick', countPick)
  tasty.on('alarm', (a) => alarmsBox.set([...alarmsBox.get(), a].slice(-20)))
  tasty.on('lock', afterSnapshot((l) => lockBox.set(l)))
  tasty.on('windowVisible', (visible) => windowVisibleBox.set(visible))
  tasty.on('freshness', afterSnapshot((f) => freshnessBox.set(f)))
  tasty.on('unsaved', afterSnapshot((u) => unsavedBox.set(u)))
  tasty.on('update', afterSnapshot((u) => updatesBox.set(u)))
  tasty.on('userState', afterSnapshot(applyUserState))
  tasty.on('watchlists', afterSnapshot(putWatchlists))
  tasty.on('alerts', afterSnapshot((v) => alertsBox.set(v)))

  // before a reload it may have held some
  tasty.setDraft(false)
  const init = await tasty.init()
  const { boot } = init
  const { status } = boot
  hooks = boot.testHooks
  lastSession = status.sessionId
  serverWasUp = status.server?.state === 'connected'
  statusBox.set(status)
  settingsBox.set(boot.settings)
  showLook(boot.look)
  accountBox.set(boot.account)
  linkBox.set({ ...boot.link })
  lockBox.set(boot.lock)
  freshnessBox.set(boot.freshness)
  resultsBox.set(boot.results)
  newsBox.set(boot.news)
  unsavedBox.set(boot.unsaved)
  updatesBox.set(boot.updates)
  watchlistsBox.set(boot.watchlists)
  alertsBox.set(boot.alerts)
  seedQuotes(boot.quotes)
  for (const entry of boot.userState) applyUserState(entry)
  for (const apply of pending) apply()
  pending = null
  // Defer secondary IPC fetches until after the first painted frame.
  setTimeout(() => {
    void tasty.intents().then((list) => {
      for (const i of list) putIntent(i)
    }, () => {})
    if (!agentBox.get()) void refreshAgent()
  }, 0)
  return init
}

export const useStatus = () => statusBox.use()
export const useSettings = () => settingsBox.use()
export const useAccount = () => accountBox.use()
export const useAgent = () => agentBox.use()
export const useLock = () => lockBox.use()
export const useFreshness = () => freshnessBox.use()
export const useUnsaved = () => unsavedBox.use()
export const useUpdates = () => updatesBox.use()
export const useWatchlists = () => watchlistsBox.use()
export const useAlerts = () => alertsBox.use()
export const useIntents = () => intentsBox.use()
/** The account's orders that work: neither ended nor replaced. The same list until one of them changes. */
export function useWorkingOrders(): Order[] {
  const { orders } = useAccount()
  const intents = useIntents()
  const last = useRef<Order[]>([])
  return useMemo(() => {
    const now = workingOrders({ orders, intents: [...intents.values()] })
    if (now.length !== last.current.length || now.some((o, n) => o !== last.current[n])) last.current = now
    return last.current
  }, [orders, intents])
}
export const useResults = () => resultsBox.use()
export const useNews = () => newsBox.use()
export const useHeld = () => heldBox.use()

/** While mounted, the caller shows what came of these (intent ids, or ids asked with), so the app's results do not. */
export function useHold(ids: string[]) {
  const key = ids.join()
  useLayoutEffect(() => {
    if (!key) return
    const mine = key.split(',')
    heldBox.set([...heldBox.get(), mine])
    return () => heldBox.set(heldBox.get().filter((x) => x !== mine))
  }, [key])
}

let drafts = 0
/** While `held` anywhere, a restart for an update asks first: order input that was not sent would be gone. */
export function useDraft(held: boolean) {
  useEffect(() => {
    if (!held) return
    if (drafts++ === 0) tasty.setDraft(true)
    return () => {
      if (--drafts === 0) tasty.setDraft(false)
    }
  }, [held])
}

export const useAlarms = () => alarmsBox.use()

export function useLinked(color: LinkColor): Instrument | undefined {
  const l = linkBox.use()
  return color === 'none' ? undefined : l[color]
}

const picks: Partial<Record<LinkColor, number>> = {}
const countPick = (color: LinkColor) => (picks[color] = (picks[color] ?? 0) + 1)
/** A symbol was asked for in that link group since this window opened, also one still being looked up. */
export const wasPicked = (color: LinkColor) => !!picks[color]

/**
 * Call when a symbol is asked for in a link group, before looking it up. The
 * returned check says whether it is still the newest pick there, in any panel
 * or window: answers may come in any order, only the newest pick is applied.
 */
export function startPick(color: LinkColor): () => boolean {
  if (color === 'none') return () => true
  const mine = countPick(color)
  tasty.pickLink(color)
  return () => picks[color] === mine
}

/** This window's picks per link group that the main process has not answered yet. */
const unanswered: Partial<Record<LinkColor, number>> = {}

/** What every window shows. A group picked in here since keeps that pick: these links are older, and the answer to it comes after. */
function takeLinks({ links, answers }: LinkUpdate) {
  if (answers && unanswered[answers]) unanswered[answers]--
  const newer = Object.entries(linkBox.get()).filter(([color]) => unanswered[color as LinkColor])
  linkBox.set({ ...links, ...Object.fromEntries(newer) })
}

/** Which pick in that link group is the newest: another one since, in any panel or window, is another text. */
export const newestPick = (color: LinkColor) => `${color} ${picks[color] ?? 0}`

/** Shows what a pick found, once it is looked up: that is no newer pick (startPick). */
export function setLinked(color: LinkColor, inst: Instrument) {
  if (color === 'none') return
  unanswered[color] = (unanswered[color] ?? 0) + 1
  linkBox.set({ ...linkBox.get(), [color]: inst })
  tasty.setLink(color, inst)
}

/** A pick that needs no looking up. */
export function pickLinked(color: LinkColor, inst: Instrument) {
  startPick(color)
  setLinked(color, inst)
}

/** Show `symbol` in every panel of the link group (a click on a position or an order). */
export function linkTo(color: LinkColor, symbol: string) {
  const newest = startPick(color)
  void tasty
    .resolve(symbol)
    .then((inst) => newest() && setLinked(color, inst))
    .catch(() => {})
}

/** Why nothing can be sent, changed or cancelled now, when this app has no connection to its server. */
export function useOffline(): string | undefined {
  const status = useStatus()
  const updating = useUpdates()?.server?.restarting
  if (updating) return 'The server is updating'
  return status && status.server?.state !== 'connected' ? 'Offline: not connected to the server' : undefined
}

/** Gives these sends up, while one of them is tried again after surely coming back unsent. Only while offline is it certain that nothing is out. */
export function useStop(ids: string[]): (() => void) | undefined {
  const waiting = waitingBox.use()
  return ids.some((id) => waiting.includes(id)) ? () => void tasty.stopSends(ids) : undefined
}

/** Connected, and the server did not grant this device `p`. Only says so: the server is what refuses. */
export function useLacks(p: DevicePermission): boolean {
  const server = useStatus()?.server
  return server?.state === 'connected' && !server.permissions.includes(p)
}

export function positionQty(symbol: string): number {
  return accountBox.get().positions.find((p) => p.symbol === symbol)?.quantity ?? 0
}

/** Whether that quantity may be old: an order filled in it, and the server is reading it again. */
export function positionStale(symbol: string): boolean {
  return !!accountBox.get().positions.find((p) => p.symbol === symbol)?.stale
}

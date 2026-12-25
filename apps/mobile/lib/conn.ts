// The link to the Tasty Desk server: pairing, challenge auth with the Secure
// Enclave device key, instant reconnect on foreground, and the biometric trade
// key. Everything the UI shows about the server comes from the `conn` store.
import type { CandleUpdate, ConnectionStatus, DeviceInfo, OrderIntent, TimeSaleUpdate } from '@tasty-desk/core/types'
import {
  CLOSE,
  ERR,
  RpcError,
  normalizePairingCode,
  normalizeServerUrl,
  parsePairingLink,
  readOnlyContent,
  toBase64Url,
  tradeKeyPayload,
  type ClientState,
  type MethodName,
  type Params,
  type Result,
  type TastyDeskClient,
  type UserStateEntry
} from '@tasty-desk/protocol'
import { One } from 'one'
import { dropCache } from './cache'
import { applyAccount, applyAccounts, approvals, clearAccounts, hasAccount, markAccountsStale, watchlists } from './data'
import { confirmTrade, deviceKey, dropTradeKey, forgetDeviceKeys, hasTradeHardware, localTradeKey, tradePublicKey } from './device'
import { DeskClient } from './deskClient'
import { tradeKeyReason } from './gate'
import { alarms, clearIntents, intentsListed, putIntents, saysOutcome } from './intents'
import { assertUnlocked, drawLock } from './lock'
import { clearOptionsData, markSurfacesStale, setMetrics, setSurface } from './optionsData'
import { readJson, removeKey, stored, writeJson } from './persist'
import { mark, markResumeLive, markResumeStart } from './perf'
import { applyBatch, markAllStale, releaseQuotes } from './quotes'
import { createStore } from './store'
import { envLabel } from './ticket'
import { clearTicks } from './ticks'

export const APP_VERSION = '0.2.3'

export interface Pairing {
  url: string
  deviceId: string
  serverId?: string
  serverName?: string
  /** pinned self-signed certificate (hex), when the link had one */
  fingerprint?: string
  pairedAt: string
}

export type TradeKeyState =
  /** not checked yet */
  | 'unknown'
  /** registered and present on this phone */
  | 'ready'
  /** the server supports it and this phone has none registered: set up with one biometric prompt */
  | 'setup'
  /** the server holds a key this phone no longer has (biometrics re-enrolled): an admin must reset it */
  | 'reset'
  /** the server is too old to check trade keys: no trading until it is updated */
  | 'oldServer'
  /** not an iPhone build (web dev): no trading */
  | 'unsupported'

export interface Conn {
  pairing: Pairing | null
  state: ClientState
  error?: string
  closeCode?: number
  device: DeviceInfo | null
  status: ConnectionStatus | null
  serverVersion?: string
  features: string[]
  tradeKey: TradeKeyState
  tradeKeyError?: string
  secureEnclave?: boolean
}

const saved = readJson<{ pairing: Pairing; device?: DeviceInfo; status?: ConnectionStatus }>('td.pairing')

export const conn = createStore<Conn>({
  pairing: saved?.pairing ?? null,
  state: 'idle',
  device: saved?.device ?? null,
  status: saved?.status ?? null,
  features: [],
  tradeKey: 'unknown'
})

function persistPairing() {
  const c = conn.get()
  if (c.pairing) writeJson('td.pairing', { pairing: c.pairing, device: c.device ?? undefined, status: c.status ?? undefined })
}

// ------------------------------------------------------------------ event bus (survives client replacement)

type Bus = {
  candles: CandleUpdate
  timesales: TimeSaleUpdate
  userState: UserStateEntry
  /** the server reported an order action (sent from any device, or by an agent) */
  intent: OrderIntent
  ready: void
  /** this phone is with another server now, or with the same one in another environment, or with none */
  left: void
}
const bus = new Map<keyof Bus, Set<(p: never) => void>>()
export function onServer<E extends keyof Bus>(name: E, cb: (p: Bus[E]) => void): () => void {
  let set = bus.get(name)
  if (!set) bus.set(name, (set = new Set()))
  set.add(cb as (p: never) => void)
  return () => set!.delete(cb as (p: never) => void)
}
function emit<E extends keyof Bus>(name: E, p: Bus[E]) {
  for (const cb of bus.get(name) ?? []) {
    try {
      ;(cb as (p: Bus[E]) => void)(p)
    } catch (e) {
      console.error(`listener for ${name} failed`, e)
    }
  }
}

// ------------------------------------------------------------------ client

let client: TastyDeskClient | null = null
/** The current client, for components that subscribe (re-renders when it is replaced). */
export const clientRef = createStore<TastyDeskClient | null>(null)
function setClient(c: TastyDeskClient | null) {
  client = c
  clientRef.set(backgroundAt ? null : c)
}

export function getClient(): TastyDeskClient | null {
  return client
}

function makeClient(url: string, deviceId: string | undefined, key: Awaited<ReturnType<typeof deviceKey>>): TastyDeskClient {
  const c = new DeskClient({
    url,
    deviceId,
    signer: key,
    client: { name: 'Tasty Desk iOS', version: APP_VERSION, platform: 'ios' },
    timeoutMs: 20_000,
    log: (m) => console.log(`[tdsrv] ${m}`)
  })
  c.on('state', ({ state, error, closeCode }) => {
    if (state !== 'ready') {
      markAllStale()
      markAccountsStale()
      markSurfacesStale()
      intentsListed.set(false)
      // the server sends the ones still open again after a reconnect
      approvals.set([])
    }
    conn.set((s) => ({ ...s, state, error: state === 'ready' ? undefined : (error ?? s.error), closeCode }))
  })
  c.on('ready', (msg) => {
    mark('socketReady')
    const id = c.server?.id
    const { pairing: before, status } = conn.get()
    // Another server, or this one between simulator, sandbox and live: its accounts, orders and prices have nothing to do with the ones on screen.
    if (before?.serverId && (before.serverId !== id || (status && status.env !== msg.status.env))) forgetServerData()
    conn.set((s) => ({
      ...s,
      device: msg.device,
      status: msg.status,
      serverVersion: c.server?.version,
      features: [...c.features],
      // while pairing again, the saved pairing is still the old one: pair() replaces it
      pairing: s.pairing && s.pairing.deviceId === c.deviceId ? { ...s.pairing, serverId: id, serverName: c.server?.name ?? s.pairing.serverName } : s.pairing
    }))
    persistPairing()
    void afterReady(c)
    emit('ready', undefined)
  })
  let first = true
  c.on('quotesReleased', (symbols) => releaseQuotes(symbols))
  c.on('quotes', (b) => {
    applyBatch(b)
    if (first) {
      first = false
      requestAnimationFrame(() => mark('firstLive'))
    }
    if (resumePending) {
      resumePending = false
      requestAnimationFrame(() => markResumeLive())
    }
  })
  c.on('status', (status) => {
    if (status.marketData !== 'connected') markAllStale()
    conn.set((s) => ({ ...s, status }))
  })
  c.on('device', (device) => {
    conn.set((s) => ({ ...s, device }))
    void checkTradeKey(c)
  })
  c.on('account', (a) => (hasAccount() ? applyAccount(a) : void loadAccounts(c)))
  c.on('intent', (i) => {
    takeIntents(c, i)
    emit('intent', i)
  })
  c.on('alarm', (a) => alarms.set((list) => [a, ...list].slice(0, 20)))
  c.on('approval', (a) => approvals.set((list) => [...list.filter((x) => x.id !== a.id), a]))
  c.on('approvalDone', ({ id }) => approvals.set((list) => list.filter((x) => x.id !== id)))
  c.on('watchlists', (w) => watchlists.set(w))
  c.on('candles', (u) => emit('candles', u))
  c.on('timesales', (u) => emit('timesales', u))
  c.on('userState', (e) => emit('userState', e))
  c.on('metrics', setMetrics)
  c.on('surface', setSurface)
  return c
}

/**
 * What came from a server belongs to it and its environment. All of it goes here, when the phone leaves them, and what is
 * still on its way from there is dropped when it comes. Only the ids of what was sent stay saved (lib/sent.ts).
 */
function forgetServerData() {
  clearAccounts()
  clearIntents()
  clearTicks()
  clearOptionsData()
  dropCache()
  emit('left', undefined)
}

let loading: Promise<void> | null = null

/** Every account, and which of them this device last chose. */
function loadAccounts(c: TastyDeskClient): Promise<void> {
  return (loading ??= Promise.all([c.call('account.snapshots'), c.call('account.snapshot')])
    .then(([all, mine]) => c === client && applyAccounts(all, mine.accountNumber))
    .then(
      () => {},
      () => {} /* not logged in yet: the account event follows */
    )
    .finally(() => {
      loading = null
    }))
}

/** What became of recent order actions, whoever sent them. */
export async function loadIntents() {
  const c = client
  if (!c) return
  const [open, recent] = await Promise.all([c.call('intents.list', { unresolved: true }), c.call('intents.list', { limit: 100 })])
  if (c !== client) return
  takeIntents(c, ...recent, ...open)
  intentsListed.set(c.state === 'ready')
}

/** On connecting: until it is done, what became of a bracket's exits is not known. */
async function listIntents(c: TastyDeskClient): Promise<void> {
  if (c !== client || c.state !== 'ready' || intentsListed.get()) return
  try {
    await loadIntents()
  } catch (e) {
    console.warn('intents', e)
    setTimeout(() => void listIntents(c), 5000)
  }
}

/** Take in what server `c` reported. A report that does not say what became of its intent has it asked for again, once. */
export function takeIntents(c: TastyDeskClient, ...list: OrderIntent[]) {
  putIntents(...list)
  for (const id of new Set(list.filter((i) => !saysOutcome(i)).map((i) => i.id)))
    void c.call('intents.get', { intentId: id }).then(
      (i) => {
        if (c !== client) return
        putIntents(i)
        emit('intent', i)
      },
      (e) => console.warn('intents.get', e)
    )
}

async function afterReady(c: TastyDeskClient) {
  await Promise.all([loadAccounts(c), listIntents(c)])
  if (c.features.includes('watchlists')) {
    try {
      const w = await c.call('watchlists.get')
      // First device on this server: seed it with the local lists.
      if (w.rev === 0 && !w.lists.length) watchlists.set(await c.call('watchlists.set', { lists: watchlists.get().lists, baseRev: 0 }))
      else watchlists.set(w)
    } catch (e) {
      console.warn('watchlists', e)
    }
  }
  await checkTradeKey(c)
}

/** Work out the trade key state without prompting. */
async function checkTradeKey(c: TastyDeskClient) {
  if (!hasTradeHardware()) return conn.set((s) => ({ ...s, tradeKey: 'unsupported' }))
  if (!c.features.includes('tradeConfirm')) return conn.set((s) => ({ ...s, tradeKey: 'oldServer' }))
  const local = await localTradeKey()
  const registered = One.Storage.getItem(stored('td.tradekey'))
  const onServer = !!c.device?.tradeKey
  const state: TradeKeyState = onServer ? (local && registered === local.publicKey ? 'ready' : 'reset') : 'setup'
  conn.set((s) => ({ ...s, tradeKey: state, secureEnclave: local?.secureEnclave ?? s.secureEnclave }))
}

/** Register the biometric trade key (one Face ID / Touch ID prompt). */
export async function setUpTradeKey(): Promise<void> {
  assertUnlocked()
  const c = client
  if (!c || c.state !== 'ready' || !c.server || !c.deviceId) throw new Error('Connect to the server first')
  try {
    const key = await tradePublicKey()
    const payload = tradeKeyPayload({ serverId: c.server.id, deviceId: c.deviceId, publicKey: key.publicKey })
    const proof = await confirmTrade(payload, 'Turn on Face ID / Touch ID order confirmation')
    const device = await c.call('device.setTradeKey', { publicKey: key.publicKey, proof: toBase64Url(proof) })
    One.Storage.setItem(stored('td.tradekey'), key.publicKey)
    conn.set((s) => ({ ...s, device, tradeKey: 'ready', tradeKeyError: undefined, secureEnclave: key.secureEnclave }))
  } catch (e) {
    conn.set((s) => ({ ...s, tradeKeyError: (e as Error).message }))
    throw e
  }
}

// ------------------------------------------------------------------ lifecycle

/** Connect as the paired device (no-op when unpaired or already connecting). */
export async function start() {
  const p = conn.get().pairing
  if (!p || client) return
  const key = await deviceKey()
  // another start (or a pairing) got here first: one connection per app
  if (client) return
  conn.set((s) => ({ ...s, secureEnclave: key.secureEnclave }))
  const c = makeClient(p.url, p.deviceId, key)
  setClient(c)
  c.connect()
}

let backgroundAt = 0
let resumePending = false

/** App lifecycle: reconnect at once when it comes back (iOS suspends sockets). */
export function watchAppState(): () => void {
  return One.AppState.subscribe((state) => {
    if (state === 'background') {
      backgroundAt = Date.now()
      // Release the mounted screens' subscriptions without closing the order connection.
      clientRef.set(null)
      return
    }
    if (state !== 'active' || !backgroundAt) return
    const away = Date.now() - backgroundAt
    backgroundAt = 0
    clientRef.set(client)
    const c = client
    if (!c) return
    markResumeStart()
    resumePending = true
    // A socket that sat in a suspended app for more than a moment is usually
    // dead without knowing it; replacing it beats waiting for the heartbeat.
    if (away > 2000 || c.state !== 'ready') {
      c.close()
      c.connect()
    }
  })
}

export interface PairInput {
  link?: string
  url?: string
  code?: string
  name: string
}

/** Pair with a link (QR / paste) or URL + code. Then registers the trade key (one prompt). */
export async function pair(input: PairInput): Promise<void> {
  assertUnlocked()
  let url: string
  let code: string
  let fingerprint: string | undefined
  let serverName: string | undefined
  if (input.link?.trim()) {
    const l = parsePairingLink(input.link.trim())
    url = l.url
    code = l.code
    fingerprint = l.fingerprint
    serverName = l.name
  } else {
    if (!input.url?.trim() || !input.code?.trim()) throw new Error('Enter the server address and the pairing code')
    url = normalizeServerUrl(input.url)
    code = normalizePairingCode(input.code)
  }
  if (fingerprint) throw new Error('This server uses a self-signed certificate. The iPhone app cannot pin it yet: use a certificate from a CA (for example `tailscale cert`) or the tailnet address over HTTP.')
  if (client) {
    client.close()
    setClient(null)
  }
  // iOS keeps keys when an app is deleted, and a server never registers one twice, not even a revoked device's: an unpaired phone starts with new ones.
  if (!conn.get().pairing) await forgetDeviceKeys()
  const key = await deviceKey()
  const c = makeClient(url, undefined, key)
  setClient(c)
  let device: DeviceInfo
  try {
    device = await c.pair(code, input.name.trim() || 'iPhone')
  } catch (e) {
    // A failed pairing changes nothing: go back to the server this phone is paired with.
    if (client === c) {
      setClient(null)
      void start()
    }
    throw e
  }
  conn.set((s) => ({
    ...s,
    pairing: { url, deviceId: device.id, serverId: c.server?.id, serverName: c.server?.name ?? serverName, fingerprint, pairedAt: new Date().toISOString() },
    device,
    secureEnclave: key.secureEnclave
  }))
  persistPairing()
  void drawLock()
}

/** Forget the server and both keys on this phone. The device stays listed on the server until revoked there. */
export async function unpair() {
  assertUnlocked()
  client?.close()
  setClient(null)
  await forgetDeviceKeys()
  await dropTradeKey()
  removeKey('td.pairing')
  removeKey('td.tradekey')
  forgetServerData()
  approvals.set([])
  conn.set({ pairing: null, state: 'idle', device: null, status: null, features: [], tradeKey: 'unknown' })
  void drawLock()
}

// ------------------------------------------------------------------ calls

export function call<M extends MethodName>(method: M, ...args: Params<M> extends void ? [] : [Params<M>]): Promise<Result<M>> {
  if (!client) return Promise.reject(new RpcError(ERR.notConnected, 'Not connected to the Tasty Desk server'))
  return client.call(method, ...args)
}

/**
 * The client, for an order action it signs with the trade key. The biometric
 * prompt signs the exact order; the server checks it and refuses anything
 * else from this phone (PROTOCOL.md §2a).
 */
export function signingClient(): TastyDeskClient {
  assertUnlocked()
  const c = client
  if (!c || c.state !== 'ready') throw new RpcError(ERR.notConnected, 'Not connected to the Tasty Desk server. Nothing was sent.')
  const why = tradeKeyReason(conn.get())
  if (why) throw new Error(why)
  return c
}

/**
 * Read-only on, for everyone, needs no key. Turning it off gives trading back
 * to every device and agent that may trade, so the trade key signs it.
 */
export async function setReadOnly(readOnly: boolean): Promise<void> {
  if (readOnly) return void (await call('server.setReadOnly', { readOnly }))
  const c = signingClient()
  const env = c.status?.env ?? ''
  await c.confirmedCall('server.setReadOnly', { readOnly }, readOnlyContent(env), confirmTrade, `TURN OFF READ-ONLY · ${envLabel(c.status?.env)}`)
}

export function isFatal(code?: number) {
  return code === CLOSE.revoked || code === CLOSE.authFailed || code === CLOSE.badRequest
}

// The link to the Tasty Desk server: pairing, challenge auth with the Secure
// Enclave device key, instant reconnect on foreground, and the biometric trade
// key. Everything the UI shows about the server comes from the `conn` store.
import type { CandleUpdate, ConnectionStatus, DeviceInfo, SyncedDrawings, TimeSaleUpdate } from '@tasty-desk/core/types'
import {
  CLOSE,
  ERR,
  RpcError,
  TastyDeskClient,
  normalizePairingCode,
  normalizeServerUrl,
  parsePairingLink,
  toBase64Url,
  tradeKeyPayload,
  type ClientState,
  type MethodName,
  type Params,
  type Result
} from '@tasty-desk/protocol'
import { One } from 'one'
import { account, approvals, watchlists } from './data'
import { authenticate, confirmTrade, deviceKey, dropTradeKey, forgetDeviceKeys, hasTradeHardware, tradePublicKey, TRADE_TAG } from './device'
import { DeskKeys } from './keys'
import { readJson, removeKey, writeJson } from './persist'
import { mark, markResumeLive, markResumeStart } from './perf'
import { applyBatch, markAllStale } from './quotes'
import { createStore } from './store'

export const APP_VERSION = '0.1.0'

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
  /** older server without trade keys: orders are confirmed with a local biometric check only */
  | 'legacy'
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
  drawings: SyncedDrawings
  ready: void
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
  clientRef.set(c)
}

export function getClient(): TastyDeskClient | null {
  return client
}

function makeClient(url: string, deviceId: string | undefined, key: Awaited<ReturnType<typeof deviceKey>>): TastyDeskClient {
  const c = new TastyDeskClient({
    url,
    deviceId,
    signer: key,
    client: { name: 'Tasty Desk iOS', version: APP_VERSION, platform: 'ios' },
    timeoutMs: 20_000,
    log: (m) => console.log(`[tdsrv] ${m}`)
  })
  c.on('state', ({ state, error, closeCode }) => {
    if (state !== 'ready') markAllStale()
    conn.set((s) => ({ ...s, state, error: state === 'ready' ? undefined : (error ?? s.error), closeCode }))
  })
  c.on('ready', (msg) => {
    mark('socketReady')
    conn.set((s) => ({
      ...s,
      device: msg.device,
      status: msg.status,
      serverVersion: c.server?.version,
      features: [...c.features],
      pairing: s.pairing ? { ...s.pairing, serverId: c.server?.id, serverName: c.server?.name ?? s.pairing.serverName } : s.pairing
    }))
    persistPairing()
    void afterReady(c)
    emit('ready', undefined)
  })
  let first = true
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
  c.on('status', (status) => conn.set((s) => ({ ...s, status })))
  c.on('device', (device) => {
    conn.set((s) => ({ ...s, device }))
    void checkTradeKey(c)
  })
  c.on('account', (a) => account.set(a))
  c.on('approval', (a) => approvals.set((list) => [...list.filter((x) => x.id !== a.id), a]))
  c.on('approvalDone', ({ id }) => approvals.set((list) => list.filter((x) => x.id !== id)))
  c.on('watchlists', (w) => watchlists.set(w))
  c.on('candles', (u) => emit('candles', u))
  c.on('timesales', (u) => emit('timesales', u))
  c.on('drawings', (d) => emit('drawings', d))
  return c
}

async function afterReady(c: TastyDeskClient) {
  try {
    account.set(await c.call('account.snapshot'))
  } catch {
    /* the account event follows */
  }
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
  if (!c.features.includes('tradeConfirm')) return conn.set((s) => ({ ...s, tradeKey: 'legacy' }))
  const local = DeskKeys ? await DeskKeys.publicKey(TRADE_TAG).catch(() => null) : null
  const registered = One.Storage.getItem('td.tradekey')
  const onServer = !!c.device?.tradeKey
  const state: TradeKeyState = onServer ? (local && registered === local.publicKey ? 'ready' : 'reset') : 'setup'
  conn.set((s) => ({ ...s, tradeKey: state, secureEnclave: local?.secureEnclave ?? s.secureEnclave }))
}

/** Register the biometric trade key (one Face ID / Touch ID prompt). */
export async function setUpTradeKey(): Promise<void> {
  const c = client
  if (!c || c.state !== 'ready' || !c.server || !c.deviceId) throw new Error('Connect to the server first')
  try {
    const key = await tradePublicKey()
    const payload = tradeKeyPayload({ serverId: c.server.id, deviceId: c.deviceId, publicKey: key.publicKey })
    const proof = await confirmTrade(payload, 'Turn on Face ID / Touch ID order confirmation')
    const device = await c.call('device.setTradeKey', { publicKey: key.publicKey, proof: toBase64Url(proof) })
    One.Storage.setItem('td.tradekey', key.publicKey)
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
      return
    }
    if (state !== 'active' || !backgroundAt) return
    const away = Date.now() - backgroundAt
    backgroundAt = 0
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
  const key = await deviceKey()
  const c = makeClient(url, undefined, key)
  setClient(c)
  const device = await c.pair(code, input.name.trim() || 'iPhone')
  conn.set((s) => ({
    ...s,
    pairing: { url, deviceId: device.id, serverId: c.server?.id, serverName: c.server?.name ?? serverName, fingerprint, pairedAt: new Date().toISOString() },
    device,
    secureEnclave: key.secureEnclave
  }))
  persistPairing()
}

/** Forget the server and both keys on this phone. The device stays listed on the server until revoked there. */
export async function unpair() {
  client?.close()
  setClient(null)
  await forgetDeviceKeys()
  await dropTradeKey()
  removeKey('td.pairing')
  removeKey('td.tradekey')
  removeKey('td.cache.v1')
  account.set(null)
  approvals.set([])
  conn.set({ pairing: null, state: 'idle', device: null, status: null, features: [], tradeKey: 'unknown' })
}

// ------------------------------------------------------------------ calls

export function call<M extends MethodName>(method: M, ...args: Params<M> extends void ? [] : [Params<M>]): Promise<Result<M>> {
  if (!client) return Promise.reject(new RpcError(ERR.notConnected, 'Not connected to the Tasty Desk server'))
  return client.call(method, ...args)
}

/**
 * An order action, confirmed with Face ID / Touch ID. With a registered trade
 * key the biometric prompt signs the exact request (the server checks it);
 * against an older server it is a local check before a plain call.
 */
export async function confirmed<M extends MethodName>(method: M, params: Params<M>, summary: string): Promise<Result<M>> {
  const c = client
  if (!c) throw new RpcError(ERR.notConnected, 'Not connected to the Tasty Desk server')
  const state = conn.get().tradeKey
  if (state === 'ready') return c.confirmedCall(method, params, confirmTrade, summary)
  if (state === 'legacy') {
    const ok = await authenticate(summary)
    if (ok !== 'ok') throw new Error(ok === 'cancelled' ? 'Cancelled. Nothing was sent.' : 'Face ID / Touch ID is not available on this iPhone.')
    return (c.call as (m: M, p: Params<M>) => Promise<Result<M>>)(method, params)
  }
  if (state === 'setup') throw new Error('Turn on Face ID / Touch ID order confirmation first (Settings › Trading).')
  if (state === 'reset')
    throw new Error(`This phone's trade key changed (biometrics were re-enrolled). On the server run: tdsrv devices trade-key-reset ${c.deviceId}`)
  throw new Error('Trading is not available on this device')
}

export function isFatal(code?: number) {
  return code === CLOSE.revoked || code === CLOSE.authFailed || code === CLOSE.badRequest
}

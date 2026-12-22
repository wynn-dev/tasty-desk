import { app } from 'electron'
import { hostname } from 'node:os'
import type { TLSSocket } from 'node:tls'
import WebSocket from 'ws'
import type { ConnectionStatus, DevicePermission, ServerLinkStatus } from '@shared/types'
import {
  TastyDeskClient,
  generateDeviceKey,
  isPairingCodeShape,
  normalizeFingerprint,
  normalizeServerUrl,
  parsePairingLink,
  sameFingerprint,
  softwareSigner,
  type ClientState,
  type DeviceSigner,
  type WebSocketLike
} from '@tasty-desk/protocol'
import { store } from './settings'

export interface PairInput {
  /** a tastydesk://pair link (fills url, code and fingerprint) */
  link?: string
  url?: string
  code?: string
  fingerprint?: string
  /** this device's name on the server */
  name?: string
}

/**
 * A `ws` socket for TastyDeskClient. With a pinned fingerprint the server's
 * self-signed certificate is accepted only if its SHA-256 matches; that is
 * checked on the upgrade response, before we send anything but the HTTP
 * upgrade request. The fingerprint we saw is reported for channel binding.
 */
export function pinnedSocket(url: string, pinned?: string): WebSocketLike {
  let seen: string | undefined
  const tls = url.startsWith('wss:')
  const ws = new WebSocket(url, {
    handshakeTimeout: 15_000,
    perMessageDeflate: false,
    maxPayload: 4 * 1024 * 1024,
    // Pinned: we verify the certificate ourselves below instead of against CAs.
    rejectUnauthorized: !pinned
  })
  ws.on('upgrade', (res) => {
    if (!tls) return
    const cert = (res.socket as TLSSocket).getPeerCertificate?.()
    seen = cert?.fingerprint256 ? normalizeFingerprint(cert.fingerprint256) : undefined
    if (pinned && (!seen || !sameFingerprint(seen, pinned))) {
      ws.terminate()
      console.error(`[server] certificate fingerprint mismatch: expected ${pinned}, got ${seen ?? 'none'}`)
    }
  })
  // The client only uses the browser-style API; never crash on stray errors.
  ws.on('error', () => {})
  const like = ws as unknown as WebSocketLike
  like.tlsFingerprint = () => seen
  return like
}

function deviceName() {
  return hostname().replace(/\.local$/, '') || 'Tasty Desk'
}

/**
 * The desktop's link to its Tasty Desk server: device key, pairing, the
 * TastyDeskClient, and a merged ConnectionStatus for the renderers.
 */
export class ServerLink {
  client: TastyDeskClient | null = null
  private signer: DeviceSigner | null = null
  private listeners = new Set<(c: TastyDeskClient) => void>()
  private lastStatus: ConnectionStatus | null = null

  constructor(private onChange: () => void, private resetDesk: () => void) {}

  /** Called for every new client (pairing or startup); wire events here. */
  onClient(cb: (c: TastyDeskClient) => void) {
    this.listeners.add(cb)
  }

  private async getSigner(): Promise<DeviceSigner> {
    if (this.signer) return this.signer
    const key = await store.loadDeviceKey() ?? await generateDeviceKey()
    return softwareSigner(key.privateKeyPkcs8, key.publicKey)
  }

  private makeClient(url: string, fingerprint: string | undefined, signer: DeviceSigner, deviceId?: string) {
    const c = new TastyDeskClient({
      url,
      signer,
      deviceId,
      client: { name: 'Tasty Desk', version: app.getVersion(), platform: process.platform },
      createSocket: (u) => pinnedSocket(u, fingerprint),
      log: (m) => console.log(`[server] ${m}`)
    })
    c.on('state', ({ state }) => {
      if (c !== this.client) return
      // The SDK announces ready before replaying subscriptions, firing ready
      // listeners or returning from pair(). Switch owners before any of those.
      if (state === 'ready') {
        const previous = store.server
        const { id: serverId, name } = c.server!
        // A legacy pairing can prove continuity by authenticating its stored device.
        const switched = !!previous && (previous.serverId ? previous.serverId !== serverId : !deviceId)
        if (switched) this.resetDesk()
        // Sends not known and seen yet stay with the pairing they went out through.
        const sent = !switched && previous?.deviceId === c.device!.id ? previous.sent : undefined
        store.setServer({ url, serverId, deviceId: c.device!.id, fingerprint, name, sent })
        this.lastStatus = c.status
      }
      this.onChange()
    })
    c.on('status', (s) => {
      if (c !== this.client) return
      this.lastStatus = s
      this.onChange()
    })
    c.on('device', () => this.onChange())
    for (const l of this.listeners) l(c)
    return c
  }

  /** Connect to the paired server, if any. */
  async start() {
    const rec = store.server
    if (!rec) return this.onChange()
    const signer = await this.getSigner()
    if (store.server !== rec) return
    this.signer = signer
    this.client?.close()
    this.client = this.makeClient(rec.url, rec.fingerprint, signer, rec.deviceId)
    this.client.connect()
    this.onChange()
  }

  /** Reconnect now (after sleep or a network change). */
  async reconnect() {
    if (store.server) await this.start()
  }

  async pair(input: PairInput): Promise<ServerLinkStatus> {
    let url = input.url?.trim()
    let code = input.code?.trim()
    let fingerprint = input.fingerprint ? normalizeFingerprint(input.fingerprint) : undefined
    if (input.link?.trim()) {
      const l = parsePairingLink(input.link)
      url = l.url
      code = l.code
      fingerprint = l.fingerprint
    }
    if (!url) throw new Error('Enter the server URL, or paste the pairing link from `tdsrv pair`.')
    if (!code || !isPairingCodeShape(code)) throw new Error('Enter the pairing code from `tdsrv pair` (like 7KQ2M-9XD4P).')
    url = normalizeServerUrl(url)
    if (fingerprint && fingerprint.length !== 64) throw new Error('The certificate fingerprint must be a SHA-256 (64 hex digits).')
    const prev = this.client
    // A pairing code registers a new device. Prepare its key before spending
    // the code, but keep the current pairing usable until the server accepts it.
    const key = await generateDeviceKey()
    const signer = await softwareSigner(key.privateKeyPkcs8, key.publicKey)
    const encrypted = await store.encryptDeviceKey(key)
    if (this.client !== prev) throw new Error('The server connection changed.')
    const previousServer = store.server
    prev?.close()
    const c = this.makeClient(url, fingerprint, signer)
    this.client = c
    try {
      await c.pair(code, input.name?.trim() || deviceName())
      if (this.client !== c) throw new Error('Pairing cancelled')
      store.saveDeviceKey(encrypted)
      this.signer = signer
    } catch (e) {
      if (this.client !== c) throw e
      c.close()
      this.client = null
      // Back to the previous server, if there was one.
      store.setServer(previousServer)
      if (store.server) void this.start()
      this.onChange()
      throw e
    }
    this.onChange()
    return this.status()
  }

  /** Forget the server and this device's key (a new pairing makes a new key). */
  forget() {
    this.client?.close()
    this.client = null
    this.lastStatus = null
    this.resetDesk()
    store.setServer(undefined)
    store.clearDeviceKey()
    this.signer = null
    this.onChange()
  }

  status(): ServerLinkStatus {
    const rec = store.server
    const c = this.client
    if (!rec && !c) return { state: 'unpaired', permissions: [] }
    const st: ClientState = c?.state ?? 'idle'
    const state: ServerLinkStatus['state'] =
      st === 'ready' ? 'connected' : st === 'failed' ? 'error' : st === 'idle' ? 'disconnected' : 'connecting'
    return {
      state,
      url: rec?.url ?? c?.url,
      error: st === 'ready' ? undefined : c?.error,
      deviceId: c?.device?.id ?? rec?.deviceId,
      deviceName: c?.device?.name,
      permissions: (c?.device?.permissions ?? []) as DevicePermission[],
      serverName: c?.server?.name ?? rec?.name,
      serverVersion: c?.server?.version,
      pinnedFingerprint: rec?.fingerprint
    }
  }

  /** What the renderers see: the server's tastytrade status plus our link to the server. */
  connectionStatus(): ConnectionStatus {
    const server = this.status()
    const s = this.lastStatus
    const connected = server.state === 'connected'
    return {
      // The server's session id: it changes when the server rebuilds its
      // tastytrade session, so renderers refetch; 0 until we have heard from it.
      sessionId: s?.sessionId ?? 0,
      // Never assume the simulator: until the server says, the env is unknown.
      env: s?.env ?? 'unknown',
      hasCredentials: connected ? !!s?.hasCredentials : false,
      readOnly: s?.readOnly ?? false,
      readOnlyLocked: s?.readOnlyLocked,
      api: connected ? (s?.api ?? 'disconnected') : 'disconnected',
      apiError: connected ? s?.apiError : server.error,
      marketData: connected ? (s?.marketData ?? 'disconnected') : 'disconnected',
      marketDataLevel: s?.marketDataLevel,
      marketDataError: connected ? s?.marketDataError : undefined,
      account: connected ? (s?.account ?? 'disconnected') : 'disconnected',
      accountError: connected ? s?.accountError : undefined,
      server
    }
  }

  get ready() {
    return this.client?.state === 'ready'
  }

  can(p: DevicePermission) {
    return !!this.client?.device?.permissions.includes(p)
  }
}

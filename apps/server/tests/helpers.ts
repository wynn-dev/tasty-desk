import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DevicePermission, OrderIntent } from '@tasty-desk/core/types'
import { TastyDeskClient, generateDeviceKey, softwareSigner, type CancelParams, type DeviceSigner, type WebSocketLike } from '@tasty-desk/protocol'
import { createPairingCode } from '../src/auth'
import { defaultConfig, ensureDir, saveConfig, serverFor, type ServerConfig } from '../src/config'
import { Store } from '../src/db'
import { createMasterKey, loadMasterKey } from '../src/secrets'
import { DeskServer, type DeskServerOptions } from '../src/server'

export interface Harness {
  server: DeskServer
  store: Store
  config: ServerConfig
  configDir: string
  url: string
  /** Stop the server and start a new one on the same database, as after a reboot. */
  restart(): Promise<void>
  close(): Promise<void>
}

/** A simulator server on a random loopback port with a throwaway config dir. */
export async function startServer(patch: Partial<ServerConfig> = {}, opts: { forceReadOnly?: boolean; heartbeatMs?: number; devicePollMs?: number; surface?: import('../src/analytics/surface').SurfaceOptions; log?: (line: string) => void; update?: DeskServerOptions['update'] } = {}): Promise<Harness> {
  const root = mkdtempSync(join(tmpdir(), 'tdsrv-test-'))
  const configDir = join(root, 'cfg')
  ensureDir(configDir)
  const configured = defaultConfig(configDir, { env: 'simulator', listen: { host: '127.0.0.1', port: 0 }, dataDir: join(configDir, 'data'), ...patch })
  createMasterKey(configDir)
  saveConfig(configDir, configured)
  const config = serverFor(configured)
  const run = async () => {
    const store = new Store(config.dataDir)
    const server = new DeskServer({
      config,
      store,
      box: loadMasterKey(configDir).box,
      forceReadOnly: !!opts.forceReadOnly,
      log: opts.log ?? (() => {}),
      devicePollMs: opts.devicePollMs ?? 100,
      heartbeatMs: opts.heartbeatMs,
      surface: opts.surface,
      update: opts.update
    })
    await server.start()
    return { server, store, url: server.url }
  }
  const stop = async () => {
    await h.server.stop()
    h.store.close()
  }
  const h: Harness = {
    ...(await run()),
    config,
    configDir,
    async restart() {
      await stop()
      Object.assign(h, await run())
    },
    async close() {
      await stop()
      rmSync(root, { recursive: true, force: true })
    }
  }
  return h
}

export interface TestClient {
  client: TastyDeskClient
  deviceId: string
  signer: DeviceSigner
}

export async function makeSigner() {
  const key = await generateDeviceKey()
  return softwareSigner(key.privateKeyPkcs8, key.publicKey)
}

/**
 * A WebSocket that hands each event over on its own turn of the event loop.
 *
 * Bun's `expect(promise).rejects` waits by running the event loop on the spot. A test that reached it
 * straight from a reply would do so inside this socket's message callback, and the nested loop read other
 * sockets into the buffer Bun was still parsing: the socket then dropped with 1002 "unsupported control
 * frame", and a later test failed with "Not connected". The desktop and tdsrv don't wait that way.
 */
function testSocket(url: string): WebSocketLike {
  const ws = new WebSocket(url)
  const out: WebSocketLike = {
    get binaryType() {
      return ws.binaryType
    },
    set binaryType(t) {
      ws.binaryType = t as BinaryType
    },
    get readyState() {
      return ws.readyState
    },
    get bufferedAmount() {
      return ws.bufferedAmount
    },
    send: (data) => ws.send(data as string),
    close: (code, reason) => ws.close(code, reason),
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null
  }
  ws.onopen = (e) => void setImmediate(() => out.onopen?.(e))
  ws.onmessage = (e) => void setImmediate(() => out.onmessage?.(e))
  ws.onclose = (e) => void setImmediate(() => out.onclose?.(e))
  ws.onerror = (e) => void setImmediate(() => out.onerror?.(e))
  return out
}

export function newClient(url: string, signer: DeviceSigner, deviceId?: string, platform = 'test') {
  return new TastyDeskClient({ url, signer, deviceId, createSocket: testSocket, client: { name: 'test', version: '1', platform }, timeoutMs: 15_000 })
}

/** Pair a fresh device with the given permissions; platform 'ios' is the phone app. */
export async function pairClient(h: Harness, permissions: DevicePermission[] = ['read', 'preview'], platform?: string): Promise<TestClient> {
  const code = createPairingCode(h.store, { ttlMs: 60_000, permissions })
  const signer = await makeSigner()
  const client = newClient(h.url, signer, undefined, platform)
  const device = await client.pair(code, 'Test device')
  return { client, deviceId: device.id, signer }
}

/** Cancel as every device does: a review, then the send of exactly that. */
export async function cancelOrder(client: TestClient['client'], params: CancelParams): Promise<OrderIntent> {
  const i = await client.prepareCancel(params)
  return client.submitIntent({ intentId: i.id, accountNumber: params.accountNumber })
}

export async function waitFor<T>(fn: () => T | undefined | null | false | Promise<T | undefined | null | false>, ms = 8000, what = 'condition'): Promise<T> {
  const t0 = Date.now()
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`)
    await new Promise((r) => setTimeout(r, 25))
  }
}

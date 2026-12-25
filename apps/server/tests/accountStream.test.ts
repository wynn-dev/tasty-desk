import { afterEach, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HOSTS } from '@tasty-desk/core'
import { defaultConfig, saveConfig } from '../src/config'
import { Store } from '../src/db'
import { createMasterKey, loadMasterKey } from '../src/secrets'
import { DeskServer } from '../src/server'
import { saveCredentials } from '../src/session'
import { MockMarket } from '../src/sim/market'
import { MockStreamServer } from '../src/sim/streamServer'
import { installEchoBroker } from './echoBroker'
import { pairClient, waitFor, type Harness } from './helpers'

// In the first live session the Account light stayed orange, and neither the
// app nor the log said why. A real WebSocket, a stand-in for tastytrade's
// account stream on this machine; all values are made up.

const undo: (() => unknown)[] = []
afterEach(async () => {
  for (const f of undo.splice(0).reverse()) await f()
})

it('the simulator confirms connect as captured in tastytrade-api-js#71 and answers heartbeats as documented', async () => {
  const streamer = new MockStreamServer(new MockMarket())
  await streamer.start()
  undo.push(() => streamer.stop())
  const ws = new WebSocket(`ws://127.0.0.1:${streamer.port}/account`)
  undo.push(() => ws.close())
  const replies: unknown[] = []
  ws.onmessage = (event) => replies.push(JSON.parse(event.data))
  await waitFor(() => ws.readyState === WebSocket.OPEN)
  ws.send(JSON.stringify({ action: 'connect', value: ['A1'], 'auth-token': 'Bearer mock', 'request-id': 2 }))
  await waitFor(() => replies.length === 1)
  expect(replies[0]).toEqual({
    'web-socket-session-id': expect.any(String), action: 'connect', status: 'ok', 'request-id': '2', 'ws-sequence': 1
  })
  ws.send(JSON.stringify({ action: 'heartbeat', 'auth-token': 'Bearer mock', 'request-id': 3 }))
  await waitFor(() => replies.length === 2)
  expect(replies[1]).toEqual({ 'web-socket-session-id': expect.any(String), action: 'heartbeat', status: 'ok', 'request-id': 3 })
})

it('a refused account stream is explained on the device and once in the log, until it connects', async () => {
  let accept = false
  const connects: any[] = []
  const streamer = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: (req, server) => (server.upgrade(req) ? undefined : new Response('websocket only', { status: 400 })),
    websocket: {
      message(ws, raw) {
        const m = JSON.parse(String(raw))
        if (m.action !== 'connect') return void ws.send(JSON.stringify({ status: 'ok', action: m.action, 'request-id': m['request-id'] }))
        connects.push(m)
        const answer = accept
          ? // As captured in tastytrade-api-js#71: no account list, and the request id as text.
            { 'web-socket-session-id': '5b6e2799', action: 'connect', status: 'ok', 'request-id': String(m['request-id']), 'ws-sequence': 1 }
          : { status: 'error', action: 'connect', 'web-socket-session-id': '5b6e2799', message: `failed for ${m['auth-token']}` }
        // As a binary frame, which is allowed too.
        ws.send(new TextEncoder().encode(JSON.stringify(answer)))
      }
    }
  })
  undo.push(() => streamer.stop(true))
  const host = HOSTS.sandbox.streamer
  HOSTS.sandbox.streamer = `ws://127.0.0.1:${streamer.port}`
  undo.push(() => (HOSTS.sandbox.streamer = host))
  const broker = installEchoBroker()
  undo.push(broker.restore)

  const root = mkdtempSync(join(tmpdir(), 'tdsrv-stream-'))
  undo.push(() => rmSync(root, { recursive: true, force: true }))
  const config = defaultConfig(root, { env: 'sandbox', listen: { host: '127.0.0.1', port: 0 }, dataDir: join(root, 'data') })
  createMasterKey(root)
  saveConfig(root, config)
  const { box } = loadMasterKey(root)
  const store = new Store(config.dataDir)
  undo.push(() => store.close())
  saveCredentials(store, box, 'sandbox', { clientSecret: 'made-up-client-secret-0123456789abcdef', refreshToken: 'made-up-refresh-token-0123456789abcdef' })

  const printed: string[] = []
  const server = new DeskServer({ config, store, box, forceReadOnly: true, log: (l) => printed.push(l), devicePollMs: 50 })
  await server.start()
  undo.push(() => server.stop())
  const { client } = await pairClient({ store, url: server.url } as Harness, ['read'])
  undo.push(() => client.close())
  // What the device is told, which the Mac app shows as the Account light and its tooltip.
  let light: { account: string; accountError?: string } | undefined
  client.on('status', (s) => (light = s))
  const said = () => printed.filter((l) => l.includes('Account stream:'))

  await waitFor(() => connects.length >= 3, 15_000, 'three attempts')
  await waitFor(() => light?.account === 'connecting', 5000, 'the wait for the next attempt')
  expect(light!.accountError).toMatch(/^tastytrade refused the account stream \(failed for Bearer .*hidden/)
  expect(said()).toHaveLength(1)
  expect(said()[0]).toContain('Accounts asked for: 1. Fields received: status: string, action: string, web-socket-session-id: string, message: string.')
  for (const m of connects) expect(said()[0]).not.toContain(m['auth-token'].slice('Bearer '.length))

  accept = true
  await waitFor(() => light?.account === 'connected', 15_000, 'the connection')
  expect(light!.accountError).toBeUndefined()
  expect(said()).toHaveLength(2)
  expect(said()[1]).toContain('Account stream: connected.')
}, 60_000)

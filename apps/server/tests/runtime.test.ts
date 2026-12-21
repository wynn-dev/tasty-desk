import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { RUNTIME_FILE } from '../src/paths'
import { pairClient, startServer, waitFor, type Harness } from './helpers'

// M7: `tdsrv status` reads the runtime file; it must follow a read-only
// change made at runtime by a device, not show the mode the server started in.

let h: Harness
beforeAll(async () => {
  h = await startServer()
  await waitFor(() => h.server.session.status.api === 'connected', 10_000, 'simulator brokerage')
})
afterAll(async () => h?.close())

const runtime = () => JSON.parse(readFileSync(join(h.config.dataDir, RUNTIME_FILE), 'utf8')) as { readOnly?: boolean }

describe('runtime metadata (M7)', () => {
  it('a device turning read-only on (and an admin off) updates what the CLI reads', async () => {
    expect(runtime().readOnly).toBe(false)
    const c = await pairClient(h, ['read', 'admin'])
    await c.client.call('server.setReadOnly', { readOnly: true })
    await waitFor(() => runtime().readOnly === true, 3000, 'runtime read-only on')
    await c.client.call('server.setReadOnly', { readOnly: false })
    await waitFor(() => runtime().readOnly === false, 3000, 'runtime read-only off')
    c.client.close()
  })
})

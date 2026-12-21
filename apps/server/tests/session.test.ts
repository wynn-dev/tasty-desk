import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { RUNTIME_FILE } from '../src/paths'
import { startServer, waitFor } from './helpers'

describe('session lifecycle', () => {
  it('a restart during start supersedes it instead of stranding the session (finding #16)', async () => {
    const h = await startServer()
    try {
      // start() is still connecting: restart twice right away
      void h.server.session.restart()
      void h.server.session.restart()
      await waitFor(() => h.server.session.brokerage?.isReady && h.server.session.status.api === 'connected', 10_000, 'brokerage after restarts')
      const gen = h.server.session.brokerageGen
      await new Promise((r) => setTimeout(r, 300))
      expect(h.server.session.brokerage?.isReady).toBe(true)
      expect(h.server.session.brokerageGen).toBe(gen)
    } finally {
      await h.close()
    }
  })

  it('the runtime file records the effective mode for `tdsrv status` (finding #25)', async () => {
    const h = await startServer({ env: 'production', readOnly: false }, { forceReadOnly: true, env: 'mock' })
    try {
      const rt = JSON.parse(readFileSync(join(h.config.dataDir, RUNTIME_FILE), 'utf8'))
      // configured production, effectively the simulator and locked read-only
      expect(rt).toMatchObject({ env: 'mock', readOnly: true, readOnlyLocked: true })
      expect(h.config.env).toBe('production')
    } finally {
      await h.close()
    }
  })
})

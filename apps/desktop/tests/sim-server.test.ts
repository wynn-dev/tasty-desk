import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import { launch } from '../e2e/app'
import { startSimServer } from '../scripts/sim-server.mjs'

test('the simulator keeps its database and runtime files inside its throwaway directory', async () => {
  const home = mkdtempSync(join(tmpdir(), 'tdsrv-default-'))
  // Trap default writes on every platform, including macOS and Linux as root.
  vi.stubEnv('TDSRV_HOME', home)
  vi.stubEnv('XDG_DATA_HOME', home)
  try {
    const server = await startSimServer()
    try {
      server.pair()
      expect(readdirSync(home)).toEqual([])
      expect(readdirSync(join(server.configDir, 'data', 'simulator'))).toEqual(expect.arrayContaining(['tdsrv.db', 'server.json']))
    } finally {
      await server.stop()
    }
    expect(existsSync(server.configDir)).toBe(false)
  } finally {
    vi.unstubAllEnvs()
    rmSync(home, { recursive: true, force: true })
  }
})

test('failed pairing cleans up both the simulator and the app profile', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tdsrv-setup-'))
  vi.stubEnv('TMPDIR', root)
  try {
    // Pairing fails before Electron launches, so this needs no build or display.
    await expect(launch({ permissions: 'invalid' })).rejects.toThrow('Unknown permission')
    expect(readdirSync(root)).toEqual([])
  } finally {
    vi.unstubAllEnvs()
    rmSync(root, { recursive: true, force: true })
  }
})

import { describe, expect, it } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { main } from '../src/cli'
import { configPath, defaultConfig, loadConfig, saveConfig } from '../src/config'
import { runDoctor } from '../src/doctor'
import { createMasterKey } from '../src/secrets'
import { VERSION } from '../src/version'

it('prints its version for --version', () => {
  const run = Bun.spawnSync([process.execPath, join(import.meta.dir, '../src/cli.ts'), '--version'])
  expect(run.stdout.toString()).toBe(`${VERSION}\n`)
})

it('points update at releases with server binaries and checksums', () => {
  const run = Bun.spawnSync([process.execPath, join(import.meta.dir, '../src/cli.ts'), 'update'])
  expect(run.exitCode).toBe(0)
  expect(run.stdout.toString()).toContain('SHA256SUMS')
  expect(run.stdout.toString()).toMatch(/https:\/\/github.com\/wynn-dev\/tasty-desk\/releases\s/)
})

describe('server setup diagnostics', () => {
  it('names the config file and invalid field before resolving paths', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tdsrv-config-'))
    try {
      for (const [value, problem] of [[null, 'object'], [{ dataDir: 42 }, 'dataDir'], [{ tls: {} }, 'tls']] as const) {
        writeFileSync(configPath(dir), JSON.stringify(value))
        expect(() => loadConfig(dir)).toThrow(new RegExp(`config.json.*${problem}`, 's'))
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('names the data directory when SQLite cannot open the database', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tdsrv-data-'))
    try {
      const dataDir = join(dir, 'not-a-directory')
      writeFileSync(dataDir, '')
      saveConfig(dir, defaultConfig(dir, { dataDir }))
      await expect(main(['status', '--config', dir])).rejects.toThrow(dataDir)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('keeps the master key and data private even with a group-readable service config', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tdsrv-doctor-'))
    try {
      const dataDir = join(dir, 'data')
      mkdirSync(dataDir)
      saveConfig(dir, defaultConfig(dir, { dataDir }))
      chmodSync(dir, 0o710)
      chmodSync(configPath(dir), 0o640)
      chmodSync(dataDir, 0o710)
      chmodSync(createMasterKey(dir), 0o640)
      const checks = await runDoctor(dir, { network: false })
      expect(checks.find((check) => check.name === 'config file')?.level).toBe(process.getuid?.() === 0 ? 'ok' : 'warn')
      expect(checks.find((check) => check.name === 'data dir')?.level).toBe('warn')
      expect(checks.find((check) => check.name === 'master key')?.level).toBe('fail')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

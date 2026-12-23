// Start a throwaway Tasty Desk server in simulator mode (needs `bun` on PATH).
// Used by the e2e suite and the benchmark; no tastytrade account involved.
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const CLI = resolve(import.meta.dirname, '../../server/src/cli.ts')
const PARENT = join(import.meta.dirname, 'sim-parent.mjs')

function cli(configDir, args, env = {}) {
  const r = spawnSync('bun', [CLI, ...args, '--config', configDir], { encoding: 'utf8', env: { ...process.env, ...env } })
  if (r.status !== 0) throw new Error(`tdsrv ${args.join(' ')} failed: ${r.stderr || r.stdout}`)
  return r.stdout
}

/**
 * @param {{ readOnly?: boolean, preload?: string, env?: Record<string, string>, startArgs?: string[], initArgs?: string[],
 *           setup?: (cli: (args: string[]) => string) => void }} [opts]
 *   initArgs: extra `tdsrv init` flags (e.g. ['--env', 'production'] for the live test)
 *   setup: runs after init, before start (e.g. `tdsrv login`)
 */
export async function startSimServer(opts = {}) {
  const configDir = mkdtempSync(join(tmpdir(), 'tdsrv-sim-'))
  let child
  let log = ''

  async function stopChild() {
    if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return
    child.ref()
    const exited = once(child, 'exit')
    child.kill('SIGTERM')
    const timer = setTimeout(() => child.kill('SIGKILL'), 5000)
    await exited.finally(() => clearTimeout(timer))
  }

  async function start(extra = []) {
    log = ''
    child = spawn('bun', ['--preload', PARENT, ...(opts.preload ? ['--preload', opts.preload] : []), CLI, 'start', '--config', configDir, ...(opts.readOnly ? ['--read-only'] : []), ...(opts.startArgs ?? []), ...extra], {
      env: { ...process.env, ...(opts.env ?? {}) }
    })
    let timer
    try {
      const url = await new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`tdsrv did not start:\n${log}`)), 20_000)
        child.once('error', reject)
        child.once('exit', (code) => reject(new Error(`tdsrv exited with ${code}:\n${log}`)))
        child.stderr.on('data', (d) => (log += String(d)))
        child.stdout.on('data', (d) => {
          log += String(d)
          const match = /listening\s+(\S+)/.exec(log)
          if (match) resolve(match[1])
        })
      })
      // A forgotten stop() must not keep the worker or benchmark alive.
      child.unref()
      for (const pipe of child.stdio) pipe.unref()
      return url
    } catch (error) {
      await stopChild()
      throw error
    } finally {
      clearTimeout(timer)
    }
  }

  let url
  try {
    cli(configDir, ['init', '--env', 'simulator', '--port', '0', '--data', join(configDir, 'data'), '--yes', ...(opts.initArgs ?? [])])
    opts.setup?.((args) => cli(configDir, args))
    url = await start()
  } catch (error) {
    rmSync(configDir, { recursive: true, force: true })
    throw error
  }
  return {
    url,
    configDir,
    log: () => log,
    /** One-time pairing info: { code, url, link, fingerprint, permissions, expiresAt } */
    pair(permissions = 'all') {
      return JSON.parse(cli(configDir, ['pair', '--json', '--permissions', permissions]))
    },
    cli: (args) => cli(configDir, args),
    /** Stop and start the same server (same config, data and port): a server restart. */
    async restart() {
      await stopChild()
      await start(['--port', String(new URL(url).port)])
    },
    async stop() {
      await stopChild()
      rmSync(configDir, { recursive: true, force: true })
    }
  }
}

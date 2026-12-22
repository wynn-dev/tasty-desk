// Start a throwaway Tasty Desk server in simulator mode (needs `bun` on PATH).
// Used by the e2e suite and the benchmark; no tastytrade account involved.
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const CLI = resolve(import.meta.dirname, '../../server/src/cli.ts')

function cli(configDir, args, env = {}) {
  const r = spawnSync('bun', [CLI, ...args, '--config', configDir], { encoding: 'utf8', env: { ...process.env, ...env } })
  if (r.status !== 0) throw new Error(`tdsrv ${args.join(' ')} failed: ${r.stderr || r.stdout}`)
  return r.stdout
}

/**
 * @param {{ readOnly?: boolean, env?: Record<string, string>, startArgs?: string[], initArgs?: string[],
 *           setup?: (cli: (args: string[]) => string) => void }} [opts]
 *   initArgs: extra `tdsrv init` flags (e.g. ['--env', 'production'] for the live test)
 *   setup: runs after init, before start (e.g. `tdsrv login`)
 */
export async function startSimServer(opts = {}) {
  const configDir = mkdtempSync(join(tmpdir(), 'tdsrv-sim-'))
  cli(configDir, ['init', '--env', 'simulator', '--port', '0', '--data', join(configDir, 'data'), '--yes', ...(opts.initArgs ?? [])])
  opts.setup?.((args) => cli(configDir, args))
  const spawnServer = (extra = []) =>
    spawn('bun', [CLI, 'start', '--config', configDir, ...(opts.readOnly ? ['--read-only'] : []), ...(opts.startArgs ?? []), ...extra], {
      env: { ...process.env, ...(opts.env ?? {}) },
      stdio: ['ignore', 'pipe', 'pipe']
    })
  let child = spawnServer()
  let log = ''
  const url = await new Promise((res, rej) => {
    const timer = setTimeout(() => rej(new Error(`tdsrv did not start:\n${log}`)), 20_000)
    const onData = (d) => {
      log += String(d)
      const m = /listening\s+(\S+)/.exec(log)
      if (m) {
        clearTimeout(timer)
        res(m[1])
      }
    }
    child.stdout.on('data', onData)
    child.stderr.on('data', (d) => (log += String(d)))
    child.on('exit', (code) => {
      clearTimeout(timer)
      rej(new Error(`tdsrv exited with ${code}:\n${log}`))
    })
  })
  child.stdout.on('data', (d) => (log += String(d)))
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
      const exited = new Promise((r) => child.once('exit', r))
      child.kill('SIGTERM')
      await Promise.race([exited, new Promise((r) => setTimeout(r, 5000))])
      if (child.exitCode === null) child.kill('SIGKILL')
      log = ''
      child = spawnServer(['--port', String(new URL(url).port)])
      await new Promise((res, rej) => {
        const timer = setTimeout(() => rej(new Error(`tdsrv did not restart:\n${log}`)), 20_000)
        child.stdout.on('data', (d) => {
          log += String(d)
          if (/listening\s+(\S+)/.test(log)) {
            clearTimeout(timer)
            res(undefined)
          }
        })
        child.stderr.on('data', (d) => (log += String(d)))
      })
    },
    async stop() {
      if (child.exitCode === null) {
        const exited = new Promise((r) => child.once('exit', r))
        child.kill('SIGTERM')
        await Promise.race([exited, new Promise((r) => setTimeout(r, 5000))])
        if (child.exitCode === null) child.kill('SIGKILL')
      }
      rmSync(configDir, { recursive: true, force: true })
    }
  }
}

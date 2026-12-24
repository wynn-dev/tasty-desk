// A throwaway simulator tdsrv for the app tests (no tastytrade account).
// Started once per `one test` run on a random loopback port; the iOS Simulator
// shares the host's network, so the app reaches it at 127.0.0.1.
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const CLI = resolve(process.cwd(), '../server/src/cli.ts')

export interface TestServer {
  url: string
  config: string
  cli(args: string[]): string
  /** a fresh one-time pairing link */
  pairLink(permissions?: string[]): string
  /** rows of the audit table, newest first */
  audit(limit?: number): { action: string; outcome: string; detail: string }[]
  /** stored order intents, newest first */
  intents(): { operation: string; dispatch: string | null; orderId: string | null }[]
}

let current: Promise<TestServer> | null = null

export function testServer(): Promise<TestServer> {
  current ??= start()
  return current
}

export async function start(preload?: string): Promise<TestServer> {
  const root = mkdtempSync(join(tmpdir(), 'td-mobile-test-'))
  const config = join(root, 'cfg')
  const port = 7600 + Math.floor(Math.random() * 300)
  const run = (args: string[]) => {
    const r = spawnSync('bun', [CLI, ...args, '--config', config], { encoding: 'utf8' })
    if (r.status !== 0) throw new Error(`tdsrv ${args.join(' ')} failed: ${r.stderr || r.stdout}`)
    return r.stdout
  }
  run(['init', '--env', 'simulator', '--port', String(port), '--name', 'Test desk', '--data', join(config, 'data'), '--yes'])
  const child = spawn('bun', [...(preload ? ['--preload', preload] : []), CLI, 'start', '--simulator', '--config', config], { stdio: 'ignore' })
  // don't keep the test runner alive; stop the server when it exits
  child.unref()
  process.on('exit', () => {
    child.kill()
    rmSync(root, { recursive: true, force: true })
  })
  const query = (sql: string) => {
    const r = spawnSync('sqlite3', ['-json', join(config, 'data', 'simulator', 'tdsrv.db'), sql], { encoding: 'utf8' })
    return r.stdout.trim() ? JSON.parse(r.stdout) : []
  }
  const url = `http://127.0.0.1:${port}`
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(`${url}/healthz`)).ok) break
    } catch {
      /* not yet */
    }
    await new Promise((r) => setTimeout(r, 100))
  }
  return {
    url,
    config,
    cli: run,
    pairLink(permissions = ['read', 'preview', 'trade', 'modify', 'admin']) {
      return JSON.parse(run(['pair', '--permissions', permissions.join(','), '--json'])).link as string
    },
    audit: (limit = 10) => query(`select action, outcome, coalesce(detail,'') as detail from audit where actor='device' order by id desc limit ${limit}`),
    intents: () => query("select operation, dispatch, json_extract(broker, '$.orderId') as orderId from intents order by created_at desc, rowid desc")
  }
}

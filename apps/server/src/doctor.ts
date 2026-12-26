import { accessSync, constants, existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { HOSTS, HttpTransport } from '@tasty-desk/core'
import { configPath, loadConfig, serverFor, toCoreEnv, type ServerConfig } from './config'
import { Store } from './db'
import { checkListen } from './listen'
import { DB_FILE, RUNTIME_FILE } from './paths'
import { checkOwnerOnly, loadMasterKey, masterKeyPath } from './secrets'
import { CREDENTIALS_SECRET, loadCredentials, unreadableLogin } from './session'
import { readManifest } from './service'
import { describeTls, loadTls } from './tls'
import { updateReport } from './update/command'

export type CheckLevel = 'ok' | 'warn' | 'fail' | 'skip'
export interface Check {
  level: CheckLevel
  name: string
  detail: string
}

function permCheck(name: string, p: string, want: 'file' | 'dir', systemMode?: number): Check {
  if (!existsSync(p)) return { level: 'fail', name, detail: `${p} does not exist` }
  const stat = statSync(p)
  const m = stat.mode & 0o777
  const systemConfig = stat.uid === 0 && m === systemMode
  if ((m & 0o077) && !systemConfig) return { level: 'warn', name, detail: `${p} is mode ${m.toString(8)}; run chmod ${want === 'dir' ? 700 : 600} ${JSON.stringify(p)}` }
  return { level: 'ok', name, detail: `${p} (mode ${m.toString(8)})` }
}

/** Run every check. Network checks are skipped in simulator mode. */
export async function runDoctor(configDir: string, opts: { network?: boolean; simulator?: boolean } = {}): Promise<Check[]> {
  const out: Check[] = []
  let cfg: ServerConfig
  let dataDir: string
  let autoUpdate: boolean
  try {
    const configured = loadConfig(configDir)
    ;({ dataDir, autoUpdate } = configured)
    cfg = serverFor(configured, opts.simulator)
    out.push({ level: 'ok', name: 'config', detail: `${configPath(configDir)} (env ${cfg.env}${cfg.readOnly ? ', read-only' : ''})` })
  } catch (e) {
    out.push({ level: 'fail', name: 'config', detail: (e as Error).message })
    return out
  }
  out.push(permCheck('config dir', configDir, 'dir', 0o710))
  out.push(permCheck('config file', configPath(configDir), 'file', 0o640))
  out.push(permCheck('data dir', dataDir, 'dir'))
  const noData = cfg.dataDir !== dataDir && !existsSync(cfg.dataDir)
  if (noData) out.push({ level: 'skip', name: 'simulator data', detail: `${cfg.dataDir} (its first start makes it)` })
  else if (cfg.dataDir !== dataDir) out.push(permCheck('simulator data', cfg.dataDir, 'dir'))
  if (existsSync(join(cfg.dataDir, DB_FILE))) out.push(permCheck('database', join(cfg.dataDir, DB_FILE), 'file'))
  try {
    if (!noData) accessSync(cfg.dataDir, constants.W_OK)
  } catch {
    out.push({ level: 'fail', name: 'data dir', detail: `${cfg.dataDir} is not writable` })
  }

  const updates = updateReport(readManifest(configDir), dataDir, autoUpdate)
  out.push({ level: updates.ok ? 'ok' : 'warn', name: 'updates', detail: updates.text })

  let box: ReturnType<typeof loadMasterKey>['box'] | null = null
  let keySource = ''
  try {
    const k = loadMasterKey(configDir)
    box = k.box
    keySource = k.source
    out.push({ level: 'ok', name: 'master key', detail: `from ${k.source}` })
  } catch (e) {
    out.push({ level: 'fail', name: 'master key', detail: (e as Error).message })
  }
  if (!process.env.TDSRV_MASTER_KEY && existsSync(masterKeyPath(configDir))) {
    const bad = checkOwnerOnly(masterKeyPath(configDir))
    if (bad) out.push({ level: 'fail', name: 'master key file', detail: bad })
  }

  // TLS
  if (cfg.tls) {
    try {
      const t = loadTls(cfg.tls.cert, cfg.tls.key)
      const days = Math.floor((t.validTo.getTime() - Date.now()) / 86400_000)
      out.push({ level: days < 0 ? 'fail' : days < 14 ? 'warn' : 'ok', name: 'tls', detail: `${describeTls(t)}${days < 14 ? ` (${days} days left)` : ''}` })
      const keyBad = checkOwnerOnly(cfg.tls.key)
      if (keyBad) out.push({ level: 'warn', name: 'tls key', detail: keyBad })
    } catch (e) {
      out.push({ level: 'fail', name: 'tls', detail: `cannot load ${cfg.tls.cert} / ${cfg.tls.key}: ${(e as Error).message}` })
    }
  } else out.push({ level: 'skip', name: 'tls', detail: 'not configured (plain HTTP)' })

  const listen = checkListen({ host: cfg.listen.host, tls: !!cfg.tls, allowPrivateHttp: cfg.allowPrivateHttp, insecure: false })
  out.push(
    listen.ok
      ? { level: listen.warnings.length ? 'warn' : 'ok', name: 'listen', detail: `${listen.scheme}://${cfg.listen.host}:${cfg.listen.port} (${listen.addressClass})${listen.warnings.length ? `; ${listen.warnings.join(' ')}` : ''}` }
      : { level: 'fail', name: 'listen', detail: listen.error! }
  )
  if (cfg.proxy.trustForwarded)
    out.push({ level: 'ok', name: 'proxy', detail: `trusting X-Forwarded-For from ${cfg.proxy.trustedProxies.join(', ')}` })

  // Running server?
  const rt = join(cfg.dataDir, RUNTIME_FILE)
  if (existsSync(rt)) {
    try {
      const info = JSON.parse(readFileSync(rt, 'utf8')) as { url: string; pid: number }
      const alive = (() => {
        try {
          process.kill(info.pid, 0)
          return true
        } catch {
          return false
        }
      })()
      out.push({ level: alive ? 'ok' : 'warn', name: 'server', detail: alive ? `running (pid ${info.pid}) at ${info.url}` : `stale runtime file (pid ${info.pid} is gone)` })
    } catch {
      out.push({ level: 'warn', name: 'server', detail: 'runtime file unreadable' })
    }
  } else out.push({ level: 'skip', name: 'server', detail: 'not running' })

  const env = toCoreEnv(cfg.env)
  if (env === 'mock') {
    out.push({ level: 'skip', name: 'tastytrade', detail: 'simulator: no account needed' })
    return out
  }
  let store: Store | null = null
  try {
    store = new Store(cfg.dataDir)
    // A login that is stored is never reported as missing: with no key, or the wrong one, `tdsrv login` is not the answer.
    const isStored = !!store.getSecret(`${CREDENTIALS_SECRET}:${env}`)
    const unreadable = box && unreadableLogin(store, box, env, keySource)
    const creds = box && !unreadable ? loadCredentials(store, box, env) : null
    out.push(
      creds ? { level: 'ok', name: 'credentials', detail: `stored for ${env} (encrypted)` }
        : unreadable ? { level: 'fail', name: 'credentials', detail: unreadable }
          : isStored && !box ? { level: 'warn', name: 'credentials', detail: `stored for ${env}, not checked: no master key` }
            : { level: 'fail', name: 'credentials', detail: 'none stored. Run: tdsrv login' }
    )
    if (opts.network !== false) {
      // Reachability and clock skew from the API's Date header.
      try {
        const t0 = Date.now()
        const res = await fetch(`${HOSTS[env].api}/`, { method: 'GET', signal: AbortSignal.timeout(10_000) })
        const rtt = Date.now() - t0
        const date = res.headers.get('date')
        out.push({ level: 'ok', name: 'api reachable', detail: `${HOSTS[env].api} answered HTTP ${res.status} in ${rtt} ms` })
        if (date) {
          const skew = Math.round((Date.now() - rtt / 2 - Date.parse(date)) / 1000)
          out.push({ level: Math.abs(skew) > 60 ? 'fail' : Math.abs(skew) > 5 ? 'warn' : 'ok', name: 'clock skew', detail: `${skew >= 0 ? '+' : ''}${skew} s vs tastytrade` })
        }
      } catch (e) {
        out.push({ level: 'fail', name: 'api reachable', detail: `${HOSTS[env].api}: ${(e as Error).message}` })
      }
      if (creds) {
        try {
          await new HttpTransport(env, creds, () => {}).accessToken()
          out.push({ level: 'ok', name: 'login', detail: 'refresh token works' })
        } catch (e) {
          out.push({ level: 'fail', name: 'login', detail: `token refresh failed: ${(e as Error).message}` })
        }
      }
    }
  } finally {
    store?.close()
  }
  return out
}

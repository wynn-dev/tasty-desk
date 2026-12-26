#!/usr/bin/env bun
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, hostname } from 'node:os'
import { join, resolve } from 'node:path'
import { blankSecrets, HttpTransport } from '@tasty-desk/core'
import type { DevicePermission } from '@tasty-desk/core/types'
import { DEFAULT_DEVICE_PERMISSIONS } from '@tasty-desk/core/types'
import { formatFingerprint, formatPairingLink } from '@tasty-desk/protocol'
import { createPairingCode, lacks, parsePermissionList } from './auth'
import { DEFAULT_PORT, defaultConfig, ensureDir, ENV_LABEL, loadConfig, saveConfig, serverFor, toCoreEnv, type ServerConfig, type ServerEnv } from './config'
import { Store } from './db'
import { runDoctor } from './doctor'
import { checkListen } from './listen'
import { lockDataDir, refuseUnlockedServer } from './lock'
import { agentTokenBlob, agentTokenMayBeKnownTo, newAgentToken } from './mcp/token'
import { CONFIG_FILE, DB_FILE, defaultConfigDir, defaultDataDir, RUNTIME_FILE } from './paths'
import { ask, confirm, isInteractive } from './prompt'
import { terminalQr } from './qr'
import { DiskReserve } from './reserve'
import { createMasterKey, loadMasterKey } from './secrets'
import { DeskServer } from './server'
import { installService, LAUNCHD_LABEL, moveService, planService, readManifest, uninstallService, type ServiceManifest, type ServiceSpec } from './service'
import { CREDENTIALS_SECRET, loadCredentials, saveCredentials, unreadableLogin } from './session'
import { loadTls } from './tls'
import { checkOnly, fromSource, serviceCannot, startCannot, updateProgram, updateReport, updateService } from './update/command'
import { databaseCopy, endTrial, EXIT_RESTART, programDir, programFiles, SERVICE_DIR_ENV, startedAsTrial, swapIn, updating, type ProgramFiles } from './update/files'
import { assetName, UpdateError } from './update/release'
import { RELEASE_KEY, RELEASES_API, VERSION } from './version'

// ------------------------------------------------------------------ args

interface Args {
  _: string[]
  flags: Record<string, string | true>
}

const BOOLEAN = new Set([
  'simulator',
  'read-only',
  'no-read-only',
  'insecure',
  'allow-private-http',
  'json',
  'yes',
  'force',
  'system',
  'dry-run',
  'no-verify',
  'trust-proxy',
  'no-qr',
  'help',
  'offline',
  'replace',
  'regenerate-agent-token',
  'check'
])

export function parseArgs(argv: string[]): Args {
  const out: Args = { _: [], flags: {} }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--') {
      out._.push(...argv.slice(i + 1))
      break
    }
    if (a.startsWith('--')) {
      const eq = a.indexOf('=')
      const name = eq > 0 ? a.slice(2, eq) : a.slice(2)
      if (eq > 0) out.flags[name] = a.slice(eq + 1)
      else if (BOOLEAN.has(name) || i + 1 >= argv.length || argv[i + 1].startsWith('--')) out.flags[name] = true
      else out.flags[name] = argv[++i]
    } else if (a === '-h') out.flags.help = true
    else out._.push(a)
  }
  return out
}

const flag = (a: Args, name: string): string | undefined => (typeof a.flags[name] === 'string' ? (a.flags[name] as string) : undefined)
const has = (a: Args, name: string) => a.flags[name] !== undefined

export class UsageError extends Error {}

/** Flags `service install` itself takes; everything for `start` goes after `--`. */
const SERVICE_INSTALL_FLAGS = new Set(['config', 'system', 'user-name', 'dry-run', 'yes'])
const START_FLAGS = new Set(['config', 'simulator', 'read-only', 'insecure', 'allow-private-http', 'host', 'port'])

/** Every flag each command takes, besides --config. A unit file of an installed service only ever holds START_FLAGS. */
const FLAGS: Record<string, string[]> = {
  init: ['env', 'host', 'port', 'tls-cert', 'tls-key', 'allow-private-http', 'public-url', 'trust-proxy', 'name', 'read-only', 'no-read-only', 'data', 'yes', 'force'],
  login: ['env', 'simulator', 'secret-file', 'refresh-file', 'no-verify'],
  logout: ['simulator'],
  start: [...START_FLAGS],
  pair: ['simulator', 'permissions', 'ttl', 'name', 'url', 'json', 'no-qr'],
  devices: ['simulator', 'json', 'yes', 'replace', 'regenerate-agent-token'],
  status: ['simulator', 'json'],
  doctor: ['simulator', 'offline'],
  service: [],
  update: ['check'],
  version: []
}
const DEVICES_SUBCOMMANDS = ['list', 'grant', 'deny', 'revoke', 'trade-key-reset']
const SERVICE_SUBCOMMANDS = ['install', 'uninstall', 'start', 'stop', 'restart', 'status', 'logs']

/**
 * Refuse what a command would otherwise ignore: a flag it does not take, and a
 * word that is no part of it. `start --readonly`, `start -read-only` and
 * `start read-only` all started the server with trading on. Runs before the
 * command does anything.
 */
export function checkArgs(a: Args) {
  const [cmd, sub] = a._
  if (!Object.hasOwn(FLAGS, cmd)) return // main says "Unknown command"
  if (cmd === 'devices' && sub !== undefined && !DEVICES_SUBCOMMANDS.includes(sub)) throw new UsageError(`Unknown: tdsrv devices ${sub}. It takes: ${DEVICES_SUBCOMMANDS.join(', ')}`)
  if (cmd === 'service' && !SERVICE_SUBCOMMANDS.includes(sub ?? '')) throw new UsageError(`Usage: tdsrv service ${SERVICE_SUBCOMMANDS.join('|')}`)
  // It has a check of its own: start flags go after `--` (checkServiceInstallArgs).
  if (cmd === 'service' && sub === 'install') return
  const takes = ['config', ...FLAGS[cmd]]
  const plain = (w: string) => w.replace(/^-+/, '').replace(/[-_]/g, '').toLowerCase()
  const refuse = (what: string, w: string) => {
    const meant = takes.find((t) => plain(t) === plain(w.split('=')[0]))
    return new UsageError(`${what} "${w}": tdsrv ${cmd}${cmd === 'service' ? ` ${sub}` : ''} does not take it, and nothing was done.${meant ? ` Did you mean --${meant}?` : ''} Run: tdsrv help`)
  }
  for (const f of Object.keys(a.flags)) if (!takes.includes(f)) throw refuse('Unknown option', `--${f}`)
  // The words a command takes: `devices grant ID PERM...` any number, `devices revoke ID` one, the others none.
  const words = cmd === 'devices' ? (sub === 'grant' || sub === 'deny' ? Infinity : sub && sub !== 'list' ? 3 : 2) : cmd === 'service' ? 2 : 1
  const stray = a._[words]
  if (stray !== undefined) throw refuse(stray.startsWith('-') ? 'Unknown option' : 'Unexpected word', stray)
}

function configDirOf(a: Args) {
  return resolve(flag(a, 'config') ?? defaultConfigDir())
}

// Everything a command prints goes through these two: an error from tastytrade can repeat a token.
const out = (s = '') => process.stdout.write(`${blankSecrets(s)}\n`)
const err = (s: string) => process.stderr.write(`${blankSecrets(s)}\n`)

// ------------------------------------------------------------------ help

const HELP = `tdsrv ${VERSION}: Tasty Desk server

Usage: tdsrv <command> [options]        (every command takes --config <dir>)

Setup
  init                 create config, data dir and master key
                       --env production|sandbox|simulator  --host H  --port P
                       --tls-cert F --tls-key F  --allow-private-http  --public-url URL
                       --trust-proxy  --name NAME  --read-only | --no-read-only  --data DIR  --yes  --force
  login                store tastytrade client secret + refresh token (encrypted)
                       --secret-file F --refresh-file F (or prompt / stdin)  --no-verify
  logout               delete every stored tastytrade login, from the database file too

Run
  start                run in the foreground
                       --simulator  --read-only  --insecure  --allow-private-http  --host H  --port P
  service install      install as a systemd (Linux) or launchd (macOS) service
                       --system  --user-name U  --dry-run  [-- extra start flags]
  service uninstall|start|stop|restart|status|logs

Devices
  pair                 make a one-time pairing code (and QR)
                       --permissions read,preview,trade,modify,admin  --ttl MIN  --name LABEL  --url URL  --json  --no-qr
                       trade brings modify, so that the device can cancel what it sends
  devices list         --json
  devices grant ID PERM...     add permissions (read, preview, trade, modify, admin, all);
                               trade brings modify, so that the device can cancel what it sends
  devices deny ID PERM...      remove permissions
  devices revoke ID            revoke now (live connections drop at once)
                               --regenerate-agent-token  also replace the agent (MCP) token it may know
  devices trade-key-reset ID   forget the device's Face ID / Touch ID trade key (it registers a new one)

Info
  status               --json
  doctor               check config, files, TLS, tastytrade connectivity and clock  --offline
                       pair, devices, status and doctor take --simulator: the simulator that
                       \`start --simulator\` runs has its own devices, settings and data
  update               install the newest release and restart the service (a service also does it by itself)
                       --check  only say whether there is one
  version              and what the last update did
`

// ------------------------------------------------------------------ helpers

/** The server this command is about: the configured one, or the simulator with --simulator. */
const serverOf = (a: Args) => serverFor(loadConfig(configDirOf(a)), has(a, 'simulator'))

const label = (cfg: ServerConfig) => ENV_LABEL[toCoreEnv(cfg.env)]

/** Says which server a command acted on (on stderr: --json output is for programs). */
const sayWhich = (cfg: ServerConfig) => err(`Server: ${label(cfg)}, data in ${cfg.dataDir}`)

/** The other server of this config (live or the simulator), when it is the one running: `pair` and the like may be meant for it. */
function otherRunning(a: Args): string | null {
  const cfg = loadConfig(configDirOf(a))
  if (cfg.env === 'simulator') return null
  const other = serverFor(cfg, !has(a, 'simulator'))
  const rt = runtimeInfo(other)
  return rt && `The ${label(other)} server is running at ${rt.url}. For that one: tdsrv ${a._[0]}${other.env === 'simulator' ? ' --simulator' : ''}`
}

const configFlag = (a: Args) => (a.flags.config ? ` --config ${JSON.stringify(configDirOf(a))}` : '')

/** Why every device has to pair again after the upgrade (see Store.claim). */
const pairAgain = (a: Args) =>
  `This server was upgraded from a version where the simulator and the live server shared this data folder, so it can't tell which devices and agents were allowed only in the simulator. Its devices, pairing codes, agent token and agent settings were removed, once; everything else was kept. Pair each device again: tdsrv pair${configFlag(a)}`

/** An update that fails puts the database of before back: what a command changed meanwhile would be lost without a word. */
function refuseWhileUpdating(configDir: string) {
  if (existsSync(join(configDir, CONFIG_FILE)) && updating(loadConfig(configDir).dataDir))
    throw new Error('An update of the server is being put in place, and nothing was changed. Try again in two minutes; if this stays, run: tdsrv service start')
}

function openStore(a: Args, cfg: ServerConfig) {
  const world = cfg.env === 'simulator' ? 'simulator' : 'live'
  let store: Store
  // Taking the lock and giving it back throws when a server runs on this folder already.
  if (a._[0] === 'start') new DiskReserve(cfg.dataDir).makeRoomToOpen(() => lockDataDir(cfg.dataDir)())
  // After the lock: the server that is being updated holds it until the trial is on the disk.
  if (a._[0] !== 'start' || !process.env[SERVICE_DIR_ENV]) refuseWhileUpdating(configDirOf(a))
  try {
    store = new Store(cfg.dataDir, world)
  } catch (e) {
    throw new Error(`Cannot open database in ${cfg.dataDir}: ${(e as Error).message}`)
  }
  try {
    if (store.claim(world, () => refuseUnlockedServer(cfg.dataDir))) {
      store.audit({ actor: 'cli', action: 'upgrade.grantsRemoved', outcome: 'ok' })
      // `start` says it itself, until a device is paired
      if (a._[0] !== 'start') err(pairAgain(a))
    }
    return store
  } catch (e) {
    store.close()
    throw e
  }
}

interface Runtime {
  url: string
  listenUrl?: string
  pid: number
  port: number
  env?: string
  readOnlyLocked?: boolean
}

function runtimeInfo(cfg: ServerConfig): Runtime | null {
  const p = join(cfg.dataDir, RUNTIME_FILE)
  if (!existsSync(p)) return null
  try {
    const info = JSON.parse(readFileSync(p, 'utf8'))
    process.kill(info.pid, 0)
    return info
  } catch {
    return null
  }
}

// Probe the listener itself, even if clients connect through a public proxy.
async function checkHealth(rt: Runtime, timeoutMs: number) {
  const res = await fetch(new URL('/healthz', rt.listenUrl ?? rt.url), {
    signal: AbortSignal.timeout(timeoutMs), tls: { rejectUnauthorized: false }
  } as RequestInit)
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const body = await res.json() as { ok?: boolean }
  if (body.ok !== true) throw new Error('Unexpected health response')
}

const RESTART_MS = 5000
const RESTART_TIMEOUT = 'The restarted server did not answer within 5 seconds. Check tdsrv service status and tdsrv service logs.'

async function waitForRestart(cfg: ServerConfig, deadline: number, previousPid?: number) {
  while (performance.now() < deadline) {
    const rt = runtimeInfo(cfg)
    if (rt && rt.pid !== previousPid) {
      try {
        await checkHealth(rt, Math.max(1, Math.ceil(deadline - performance.now())))
        return out(`Server running (pid ${rt.pid})`)
      } catch {
        // The listener may still be starting.
      }
    }
    await Bun.sleep(100)
  }
  throw new Error(RESTART_TIMEOUT)
}

function serverUrl(cfg: ServerConfig): string {
  if (cfg.publicUrl) return cfg.publicUrl.replace(/\/+$/, '')
  const rt = runtimeInfo(cfg)
  if (rt) return rt.url
  const h = cfg.listen.host.includes(':') ? `[${cfg.listen.host}]` : cfg.listen.host
  return `${cfg.tls ? 'https' : 'http'}://${h}:${cfg.listen.port}`
}

function table(rows: string[][]) {
  const w = rows[0].map((_, i) => Math.max(...rows.map((r) => (r[i] ?? '').length)))
  for (const r of rows) out(r.map((c, i) => (i === r.length - 1 ? c : c.padEnd(w[i]))).join('  ').trimEnd())
}

function ago(iso?: string) {
  if (!iso) return 'never'
  const s = Math.round((Date.now() - Date.parse(iso)) / 1000)
  if (s < 60) return `${s}s ago`
  if (s < 3600) return `${Math.round(s / 60)}m ago`
  if (s < 86400) return `${Math.round(s / 3600)}h ago`
  return `${Math.round(s / 86400)}d ago`
}

// ------------------------------------------------------------------ commands

async function cmdInit(a: Args) {
  const configDir = configDirOf(a)
  if (existsSync(join(configDir, CONFIG_FILE)) && !has(a, 'force'))
    throw new UsageError(`${join(configDir, CONFIG_FILE)} already exists. --force rebuilds the config from defaults and the options given, keeping the server ID, data path and read-only lock.`)
  const interactive = isInteractive() && !has(a, 'yes')
  let env = flag(a, 'env') as ServerEnv | undefined
  if (!env && interactive) env = ((await ask('Environment (production, sandbox, simulator) [simulator]: ')) || 'simulator') as ServerEnv
  env ??= 'simulator'
  if (!['production', 'sandbox', 'simulator'].includes(env)) throw new UsageError('--env must be production, sandbox or simulator')
  let host = flag(a, 'host')
  if (!host && interactive) host = (await ask('Listen address (127.0.0.1, a LAN/tailnet IP, or 0.0.0.0 with TLS) [127.0.0.1]: ')) || '127.0.0.1'
  host ??= '127.0.0.1'
  const port = Number(flag(a, 'port') ?? DEFAULT_PORT)
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new UsageError('--port must be 0-65535')
  const certPath = flag(a, 'tls-cert')
  const keyPath = flag(a, 'tls-key')
  if (!!certPath !== !!keyPath) throw new UsageError('--tls-cert and --tls-key go together')
  if (has(a, 'no-read-only') && (has(a, 'read-only') || a.flags['no-read-only'] !== true))
    throw new UsageError('Choose either --read-only or --no-read-only.')
  const prev = existsSync(join(configDir, CONFIG_FILE)) ? loadConfig(configDir) : null
  const cfg = defaultConfig(configDir, {
    serverId: prev?.serverId ?? crypto.randomUUID(),
    env,
    name: flag(a, 'name') ?? `Tasty Desk on ${hostname()}`,
    readOnly: has(a, 'read-only') || (!!prev?.readOnly && !has(a, 'no-read-only')),
    listen: { host, port },
    allowPrivateHttp: has(a, 'allow-private-http'),
    tls: certPath && keyPath ? { cert: resolve(certPath), key: resolve(keyPath) } : undefined,
    proxy: { trustForwarded: has(a, 'trust-proxy'), trustedProxies: ['127.0.0.1', '::1'] },
    publicUrl: flag(a, 'public-url'),
    dataDir: resolve(flag(a, 'data') ?? prev?.dataDir ?? defaultDataDir(configDir))
  })
  if (cfg.tls) loadTls(cfg.tls.cert, cfg.tls.key) // fail early on unreadable files
  const listen = checkListen({ host, tls: !!cfg.tls, allowPrivateHttp: cfg.allowPrivateHttp, insecure: false })
  const server = serverFor(cfg)
  ensureDir(cfg.dataDir)
  // Before the config names a folder it can't use.
  const store = openStore(a, server)
  let switchedOn: boolean
  let hasLogin = false
  let loginUnreadable = false
  let keyPathOut: string
  try {
    // An app's read-only switch is stored with the data, and outlives every init.
    switchedOn = !cfg.readOnly && store.getKv<boolean>('readOnly') === true
    ensureDir(configDir)
    keyPathOut = createMasterKey(configDir)
    // A stored login counts only when this config's master key opens it: one saved
    // under a key that is gone (a new config folder, restored data) must be saved again.
    try {
      hasLogin = !!loadCredentials(store, loadMasterKey(configDir).box, toCoreEnv(env))
    } catch {
      loginUnreadable = !!store.getSecret(`${CREDENTIALS_SECRET}:${toCoreEnv(env)}`)
    }
  } finally {
    store.close()
  }
  saveConfig(configDir, cfg)
  out(`Config     ${join(configDir, CONFIG_FILE)}`)
  out(`Master key ${keyPathOut} (keep it out of backups of the data dir)`)
  out(`Data       ${server.dataDir}`)
  out(`Env        ${cfg.env}`)
  out(`readOnly   ${cfg.readOnly ? 'on (locked) (config)' : switchedOn ? 'on: an app switched it on (config: off)' : 'off (config)'}`)
  out(`Listen     ${listen.scheme}://${host}:${port}`)
  if (hasLogin) out(`Login      stored (kept)`)
  else if (loginUnreadable) out(`Login      stored, but this master key does not open it: save it again with tdsrv login`)
  if (!listen.ok) out(`\nNote: ${listen.error}`)
  if (switchedOn) {
    out(`\nNote: read-only is still on, so no order can be sent, changed or cancelled. It was switched on in an app, and init only changes the config.`)
    out(`To turn it off: untick Read-only in the app's server settings (on the Mac: behind the LIVE badge). That needs a device with the admin permission:`)
    out(`  tdsrv devices grant <device-id> admin${configFlag(a)}     and afterwards: tdsrv devices deny <device-id> admin${configFlag(a)}`)
  }
  // What --force put back to its default without being asked: the config is rebuilt from defaults and the options given.
  const reset = (
    [
      ['--host', prev?.listen.host, host, has(a, 'host') || interactive],
      ['--port', prev?.listen.port, port, has(a, 'port')],
      ['--name', prev?.name, cfg.name, has(a, 'name')]
    ] as const
  ).filter(([, before, now, given]) => prev && !given && before !== now)
  if (reset.length) out('')
  for (const [f, before, now] of reset) out(`Note: --force put ${f} back to ${JSON.stringify(now)}; it was ${JSON.stringify(before)}. To keep it, run init again with ${f} ${JSON.stringify(before)}`)
  if (reset.some(([f]) => f !== '--name')) out('Paired devices look for the server at the old address: they stay offline until it is back, or they are paired again.')
  out('')
  if (env !== 'simulator' && !hasLogin) out(`Next: tdsrv login${configFlag(a)}`)
  const then = env !== 'simulator' && !hasLogin ? 'Then' : 'Next'
  if (has(a, 'no-read-only')) out(`${then}: tdsrv start${configFlag(a)}   (${switchedOn ? 'read-only stays on until it is switched off in the app' : 'orders can be sent by devices with the trade permission'})`)
  else out(`${then}: tdsrv start --read-only${configFlag(a)}   (or: tdsrv service install${configFlag(a)} -- --read-only)`)
}

async function readSecret(file: string | undefined, prompt: string): Promise<string> {
  if (file) {
    const v = readFileSync(file, 'utf8').trim()
    if (!v) throw new UsageError(`${file} is empty`)
    return v
  }
  const v = await ask(prompt, { hidden: true })
  if (!v) throw new UsageError('No value given')
  return v
}

async function cmdLogin(a: Args) {
  const configDir = configDirOf(a)
  const cfg = loadConfig(configDir)
  const env = toCoreEnv(has(a, 'simulator') ? 'simulator' : ((flag(a, 'env') as ServerEnv) ?? cfg.env))
  if (env === 'mock') throw new UsageError('The simulator needs no login. Set "env" to production or sandbox first (tdsrv init --force --env production --read-only).')
  const { box } = loadMasterKey(configDir)
  if (isInteractive() && !flag(a, 'secret-file'))
    out('On my.tastytrade.com: Manage → My Profile → API → OAuth Applications (scopes read, trade), then Manage → Create Grant.')
  const clientSecret = await readSecret(flag(a, 'secret-file'), 'Client secret: ')
  const refreshToken = await readSecret(flag(a, 'refresh-file'), 'Refresh token: ')
  if (!has(a, 'no-verify')) {
    process.stdout.write('Checking with tastytrade... ')
    try {
      await new HttpTransport(env, { clientSecret, refreshToken }, () => {}).accessToken()
      out('ok')
    } catch (e) {
      out('failed')
      // The cause is what tastytrade said; the message itself is about a stored login.
      const reason = (((e as Error).cause ?? e) as Error).message
      const hint = reason === 'Invalid JWT' || reason === 'Token lacks grant ID'
        ? '\nThe refresh token looks wrong or cut off. Copy the whole token from Create Grant on my.tastytrade.com. Enter the client secret first, then the refresh token.'
        : ''
      throw new Error(`tastytrade refused these credentials: ${reason}. Nothing was saved.${hint}`)
    }
  }
  const store = openStore(a, { ...cfg, env })
  try {
    saveCredentials(store, box, env, { clientSecret, refreshToken })
    store.audit({ actor: 'cli', action: 'login', args: env, outcome: 'ok' })
  } finally {
    store.close()
  }
  out(`Saved encrypted credentials for ${env}.${runtimeInfo(cfg) ? ' The running server reconnects with them now.' : ''}`)
}

/**
 * Removes every tastytrade login this config's server has stored. They are
 * all in the live data folder, whatever `env` is set now: the simulator has none.
 */
async function cmdLogout(a: Args) {
  const cfg = loadConfig(configDirOf(a))
  const dir = cfg.dataDir
  const prefix = `${CREDENTIALS_SECRET}:`
  const simulator = has(a, 'simulator')
  let stored: string[] = []
  let erased = true
  if (existsSync(join(dir, DB_FILE))) {
    refuseWhileUpdating(configDirOf(a))
    let store: Store
    try {
      store = new Store(dir)
    } catch (e) {
      throw new Error(`Cannot open database in ${dir}: ${(e as Error).message}`)
    }
    try {
      stored = store.secretNames(prefix)
      if (!simulator) {
        for (const name of stored) store.deleteSecret(name)
        erased = store.eraseDeleted()
        store.audit({ actor: 'cli', action: 'logout', args: stored.map((n) => n.slice(prefix.length)).join(',') || 'none', outcome: 'ok' })
      }
    } finally {
      store.close()
    }
  }
  const envs = stored.map((n) => n.slice(prefix.length)).join(' and ')
  if (simulator) {
    out('The simulator has no tastytrade login: nothing was removed.')
    if (stored.length) out(`The login for ${envs} is still stored in ${dir}. To remove it: tdsrv logout${configFlag(a)}`)
    return
  }
  if (stored.length) {
    out(`Removed the stored tastytrade login for ${envs} from ${dir}.`)
    out('To stop this login working anywhere, also delete its grant on my.tastytrade.com (Manage → My Profile → API → OAuth Applications).')
  } else out(`No tastytrade login was stored in ${dir}: nothing was removed.`)
  if (!erased) {
    err(`An older copy may still be readable in ${join(dir, DB_FILE)} or ${DB_FILE}-wal: the cleanup could not finish (disk full, or the database was busy). Run tdsrv logout${configFlag(a)} again.`)
    process.exitCode = 1
  }
}

/**
 * "2 orders still working …: #11, #12", from the server's own record of what
 * tastytrade last reported: nothing is asked. Empty when there is none, in the
 * simulator (its orders start over with every server), or when it can't be read.
 */
function stillWorking(server: DeskServer, when: string): string {
  if (server.session.env === 'mock') return ''
  try {
    const ids = server.engine.intents.notEnded(server.session.env)
    const more = ids.length - 10
    return ids.length ? `${ids.length} order${ids.length > 1 ? 's' : ''} still working ${when}: ${ids.slice(0, 10).map((id) => `#${id}`).join(', ')}${more > 0 ? ` and ${more} more` : ''}.` : ''
  } catch {
    return ''
  }
}

async function cmdStart(a: Args) {
  // As a service: is this a new version that has to show first that it works?
  const own = process.env[SERVICE_DIR_ENV]
  const files = own ? programFiles(own) : undefined
  const trial = files ? startedAsTrial(files, VERSION) : null
  try {
    await serve(a, files, trial)
  } catch (e) {
    // For the old version, which starts next and says why this one was not kept.
    if (trial) writeFileSync(files!.error, blankSecrets((e as Error).message), { mode: 0o600 })
    throw e
  }
}

/** The new version shows that it works: its database is open and takes a change, and it answers as itself. */
async function passTrial(server: DeskServer, store: Store, v: { from: string; to: string }) {
  store.audit({ actor: 'server', action: 'server.updated', args: `${v.from} to ${v.to}`, outcome: 'ok' })
  const res = await fetch(new URL('/healthz', server.listenUrl), { signal: AbortSignal.timeout(20_000), tls: { rejectUnauthorized: false } } as RequestInit)
  const said = (await res.json()) as { ok?: boolean; version?: string }
  if (!res.ok || said.ok !== true || said.version !== VERSION) throw new Error(`Its own health check answered HTTP ${res.status}, version ${said.version}.`)
}

async function serve(a: Args, files: ProgramFiles | undefined, trial: ReturnType<typeof startedAsTrial>) {
  const configDir = configDirOf(a)
  const cfg = serverOf(a)
  const { dataDir, autoUpdate } = loadConfig(configDir)
  const db = join(cfg.dataDir, DB_FILE)
  const forceReadOnly = process.env.TASTY_FORCE_READONLY === '1' || has(a, 'read-only')
  const { box, source } = loadMasterKey(configDir)
  const store = openStore(a, cfg)
  // Of an update that was cut off before anything changed.
  if (files && !trial) for (const f of [databaseCopy(db), `${databaseCopy(db)}.tmp`]) rmSync(f, { force: true })
  const portFlag = flag(a, 'port')
  const server: DeskServer = new DeskServer({
    config: cfg,
    store,
    box,
    forceReadOnly,
    insecure: has(a, 'insecure'),
    allowPrivateHttp: has(a, 'allow-private-http') || cfg.allowPrivateHttp,
    host: flag(a, 'host'),
    port: portFlag !== undefined ? Number(portFlag) : undefined,
    log: (l) => out(`${new Date().toISOString()} ${l}`),
    update: {
      asset: fromSource() ? undefined : assetName(),
      files,
      cannot: startCannot(configDir, dataDir, files, LAUNCHD_LABEL),
      automatic: autoUpdate,
      api: RELEASES_API,
      key: RELEASE_KEY,
      replace(v) {
        try {
          store.close()
          swapIn(files!, v, db)
        } catch (e) {
          server.updates.failedToInstall(v, (e as Error).message)
        }
        process.exit(EXIT_RESTART)
      }
    }
  })
  try {
    await server.start({ trial: !!trial })
    if (trial) {
      await passTrial(server, store, trial)
      server.open(() => endTrial(files!, trial))
    }
  } catch (e) {
    store.close()
    throw e
  }
  out(`Tasty Desk server ${VERSION}`)
  out(`  environment  ${label(cfg)}${server.session.readOnlyLocked ? ' (read-only, locked)' : server.session.readOnly ? ' (read-only)' : ''}`)
  const unreadable = unreadableLogin(store, box, toCoreEnv(cfg.env), source)
  if (unreadable) out(`  credentials  ${unreadable}`)
  out(`  listening    ${server.url}`)
  if (server.tls) out(`  tls          ${server.tls.selfSigned ? 'self-signed' : 'CA-signed'}, SHA-256 ${formatFingerprint(server.tls.fingerprint)}`)
  out(`  data         ${cfg.dataDir}`)
  out(`  devices      ${store.devices(false).length} paired`)
  out(`  pid          ${process.pid}`)
  const left = server.session.readOnly ? stillWorking(server, 'when this server last heard from tastytrade') : ''
  if (left) out(`\nNote: ${left} Read-only: the apps cannot cancel or change an order, and each can still fill. To cancel one, use tastytrade's own app.\n`)
  if (store.removedDevices() && !store.devices(false).length) out(`\n${pairAgain(a)}\n`)
  out(`Pair a device: tdsrv pair${has(a, 'simulator') ? ' --simulator' : ''}${configFlag(a)}`)
  let stopping = false
  const shutdown = async (sig: string) => {
    if (stopping) return
    stopping = true
    out(`${sig}: shutting down`)
    const left = stillWorking(server, 'at tastytrade, as far as this server knows')
    if (left) out(`Note: ${left} Stopping this server cancels no order: each can still fill. To cancel one, use tastytrade's own app.`)
    await server.stop()
    store.close()
    process.exit(0)
  }
  process.on('SIGINT', () => void shutdown('SIGINT'))
  process.on('SIGTERM', () => void shutdown('SIGTERM'))
  await new Promise(() => {})
}

/** What an owner gives a device: one that may send orders can also cancel them. */
const ableToCancel = (p: DevicePermission[]): DevicePermission[] => (p.includes('trade') ? parsePermissionList([...p, 'modify']) : p)

/** What a device can do with orders now, and what it still needs `preview` for. */
function ordersNote(d: { id: string; name: string; permissions: DevicePermission[] }, cfg: ServerConfig, a: Args) {
  const words = { place: 'place', replace: 'change', cancel: 'cancel' }
  const say = (is: (missing?: DevicePermission) => boolean) =>
    (['place', 'replace', 'cancel'] as const).filter((p) => is(lacks(d.permissions, p))).map((p) => words[p]).join(', ').replace(/, (\w+)$/, ' and $1')
  const needs = say((missing) => missing === 'preview')
  return (
    `Note: ${d.name} can now ${say((missing) => !missing)} orders${cfg.env === 'production' ? ' with real money' : ''}.` +
    (needs ? ` To ${needs} them it also needs preview: tdsrv devices grant ${d.id} preview${has(a, 'simulator') ? ' --simulator' : ''}${configFlag(a)}` : '')
  )
}

async function cmdPair(a: Args) {
  const cfg = serverOf(a)
  const perms: DevicePermission[] = flag(a, 'permissions') ? ableToCancel(parsePermissionList(flag(a, 'permissions')!)) : DEFAULT_DEVICE_PERMISSIONS
  const ttlMin = Number(flag(a, 'ttl') ?? cfg.pairingTtlMinutes)
  if (!(ttlMin > 0 && ttlMin <= 60)) throw new UsageError('--ttl must be 1-60 minutes')
  const store = openStore(a, cfg)
  let code: string
  try {
    code = createPairingCode(store, { ttlMs: ttlMin * 60_000, permissions: perms, label: flag(a, 'name') })
    store.audit({ actor: 'cli', action: 'pair', args: perms.join(','), outcome: 'ok', detail: `ttl ${ttlMin}m` })
  } finally {
    store.close()
  }
  sayWhich(cfg)
  const url = flag(a, 'url') ?? serverUrl(cfg)
  let fingerprint: string | undefined
  if (cfg.tls) {
    const t = loadTls(cfg.tls.cert, cfg.tls.key)
    if (t.selfSigned || cfg.tls.pin) fingerprint = t.fingerprint
  }
  const link = formatPairingLink({ url, code, fingerprint, name: cfg.name })
  const expires = new Date(Date.now() + ttlMin * 60_000)
  if (has(a, 'json')) {
    out(JSON.stringify({ code, url, fingerprint, link, permissions: perms, expiresAt: expires.toISOString() }))
    return
  }
  if (!has(a, 'no-qr')) out(terminalQr(link))
  out(`Pairing code  ${code}`)
  out(`Server        ${url}`)
  if (fingerprint) out(`Certificate   ${formatFingerprint(fingerprint)} (the client pins it)`)
  out(`Permissions   ${perms.join(', ')}`)
  out(`Expires       ${expires.toLocaleTimeString()} (${ttlMin} min, single use)`)
  out('')
  out('In Tasty Desk: Server → paste the link below, or enter the URL and code.')
  out(link)
  if (!runtimeInfo(cfg)) {
    out(`\nNote: the ${label(cfg)} server is not running; start it before pairing.`)
    const other = otherRunning(a)
    if (other) out(other)
  }
}

/**
 * Revoking a device does not change the agent token it could have copied. Say
 * so and offer a new one; never replace it unasked, as that cuts off the
 * owner's own agents.
 */
async function offerNewAgentToken(a: Args, store: Store, deviceId: string) {
  const asked = has(a, 'regenerate-agent-token')
  const known = agentTokenMayBeKnownTo(store).some((d) => d.id === deviceId)
  if (asked && !agentTokenBlob(store)) return out('There is no agent token to replace.')
  if (!asked && !known) return
  if (known) {
    out('')
    out('This device may still know the agent token: it could copy it, and revoking the device does not change it.')
    out('Whoever has that token can use your agent access, within the limits you set for agents.')
  }
  if (!asked) {
    const yes = !has(a, 'yes') && (await confirm('Make a new agent token now? Your own agents stop working until you give them the new one.'))
    if (!yes) {
      out(`The agent token was not changed. To replace it: tdsrv devices revoke ${deviceId} --regenerate-agent-token${has(a, 'simulator') ? ' --simulator' : ''}`)
      return out('or, in the app, Agents → Regenerate. Your own agents then need the new token.')
    }
  }
  newAgentToken(store, loadMasterKey(configDirOf(a)).box)
  store.audit({ actor: 'cli', action: 'agent.regenerateToken', outcome: 'ok' })
  out('Made a new agent token; the old one no longer works. Copy the new one from Agents in the app and give it to your agents.')
}

async function cmdDevices(a: Args) {
  const sub = a._[1] ?? 'list'
  const cfg = serverOf(a)
  const store = openStore(a, cfg)
  sayWhich(cfg)
  try {
    if (sub === 'list') {
      const ds = store.devices()
      if (has(a, 'json')) return out(JSON.stringify(ds.map(({ publicKey: _p, tradeKeyPublic, ...d }) => ({ ...d, tradeKey: !!tradeKeyPublic }))))
      if (!ds.length) return out('No devices paired yet. Run: tdsrv pair')
      table([
        ['ID', 'NAME', 'PERMISSIONS', 'TRADE KEY', 'LAST SEEN', 'STATUS'],
        ...ds.map((d) => [d.id, d.name, d.permissions.join(',') || '-', d.tradeKeyPublic ? 'biometric' : d.needsTradeKey ? 'not set up' : '-', ago(d.lastSeenAt), d.revokedAt ? `revoked ${ago(d.revokedAt)}` : 'active'])
      ])
      return
    }
    const id = a._[2]
    if (!id) throw new UsageError(`Usage: tdsrv devices ${sub} <device-id>${sub === 'revoke' || sub === 'trade-key-reset' ? '' : ' <permission...>'}`)
    const d = store.resolveDevice(id)
    if (sub === 'revoke') {
      if (d.revokedAt) {
        out(`${d.id} was already revoked.`)
        return await offerNewAgentToken(a, store, d.id)
      }
      if (isInteractive() && !has(a, 'yes') && !(await confirm(`Revoke ${d.id} "${d.name}"? It disconnects now and must pair again.`))) return out('Cancelled.')
      store.revokeDevice(d.id)
      store.audit({ actor: 'cli', action: 'devices.revoke', args: d.id, outcome: 'ok' })
      out(`Revoked ${d.id}. A running server drops its connections within a second.`)
      return await offerNewAgentToken(a, store, d.id)
    }
    if (sub === 'trade-key-reset') {
      if (!d.tradeKeyPublic) return out(`${d.id} has no trade key.`)
      store.setTradeKey(d.id, null)
      store.audit({ actor: 'cli', action: 'devices.clearTradeKey', args: d.id, outcome: 'ok' })
      return out(`Cleared the trade key of ${d.id}. It cannot trade until the app registers a new one with Face ID / Touch ID.`)
    }
    if (sub === 'grant' || sub === 'deny') {
      if (d.revokedAt) throw new Error(`${d.id} is revoked; pair it again instead.`)
      const named = parsePermissionList(a._.slice(3))
      const perms = sub === 'grant' ? ableToCancel(named) : named
      if (!perms.length) throw new UsageError('Name at least one permission: read, preview, trade, modify, admin (or all)')
      const next = has(a, 'replace')
        ? perms
        : sub === 'grant'
          ? [...new Set([...d.permissions, ...perms])]
          : d.permissions.filter((p) => !perms.includes(p))
      const out2 = store.setPermissions(d.id, parsePermissionList(next))
      store.audit({ actor: 'cli', action: `devices.${sub}`, args: `${d.id} ${perms.join(',')}`, outcome: 'ok' })
      if (sub === 'grant' && perms.some((p) => p === 'trade' || p === 'modify'))
        out(ordersNote(out2, cfg, a))
      return out(`${out2.id} now has: ${out2.permissions.join(', ') || 'nothing'}`)
    }
    throw new UsageError(`Unknown: tdsrv devices ${sub}`)
  } finally {
    store.close()
  }
}

async function cmdStatus(a: Args) {
  const configDir = configDirOf(a)
  const configured = loadConfig(configDir).env
  const cfg = serverOf(a)
  const rt = runtimeInfo(cfg)
  let health = 'not running'
  let ready = false
  if (rt) {
    try {
      await checkHealth(rt, 3000)
      ready = true
      health = `running (pid ${rt.pid})`
    } catch (e) {
      health = `not answering (${(e as Error).message})`
    }
  }
  const store = openStore(a, cfg)
  let creds = 'n/a (simulator)'
  const env = toCoreEnv(cfg.env)
  try {
    if (env !== 'mock') {
      try {
        creds = loadCredentials(store, loadMasterKey(configDir).box, env) ? 'stored' : 'missing (tdsrv login)'
      } catch (e) {
        creds = `unreadable: ${(e as Error).message}`
      }
    }
    const devices = store.devices(false)
    const svc = readManifest(configDir)
    const runs = svc && serviceServer(configDir, svc)
    // What the config says, and what a running server actually uses (flags
    // like --simulator / --read-only / TASTY_FORCE_READONLY can differ).
    const effEnv = rt?.env === 'mock' ? 'simulator' : rt?.env
    // Effective read-only of a running server: locked at start, or switched at
    // runtime by a device (kept in the shared store), never the stale start value (M7).
    const effReadOnly = rt?.readOnlyLocked || store.getKv<boolean>('readOnly') === true
    const other = otherRunning(a)
    const info = {
      version: VERSION,
      server: health,
      ...(other && { also: other }),
      url: rt?.url ?? serverUrl(cfg),
      env: `${(rt && effEnv) ?? cfg.env} (configured: ${configured}${rt ? '' : '; not running'})`,
      readOnly: ready
        ? `${effReadOnly ? `on${rt?.readOnlyLocked ? ' (locked)' : ''}` : 'off'} (configured: ${cfg.readOnly ? 'on' : 'off'})`
        : 'unknown (server not answering yet)',
      credentials: creds,
      devices: devices.length,
      pairingCodes: store.activePairingCodes(),
      service: svc ? `${svc.platform} ${svc.scope}, runs ${runs ? label(runs) : 'unknown'} (installed ${svc.installedAt.slice(0, 10)})` : 'not installed',
      config: join(configDir, CONFIG_FILE),
      data: cfg.dataDir
    }
    if (has(a, 'json')) return out(JSON.stringify(info))
    table(Object.entries(info).map(([k, v]) => [k, String(v)]))
  } finally {
    store.close()
  }
}

async function cmdDoctor(a: Args) {
  const checks = await runDoctor(configDirOf(a), { network: !has(a, 'offline'), simulator: has(a, 'simulator') })
  const mark = { ok: 'ok  ', warn: 'warn', fail: 'FAIL', skip: '--  ' }
  for (const c of checks) out(`${mark[c.level]}  ${c.name.padEnd(14)} ${c.detail}`)
  const fails = checks.filter((c) => c.level === 'fail').length
  const warns = checks.filter((c) => c.level === 'warn').length
  out('')
  out(fails ? `${fails} problem${fails > 1 ? 's' : ''} to fix.` : warns ? `No failures; ${warns} warning${warns > 1 ? 's' : ''}.` : 'All good.')
  if (fails) process.exitCode = 1
}

/**
 * Check `service install` arguments: refuse start flags given before `--`
 * (they would be silently dropped from the unit) and unknown start flags.
 */
export function checkServiceInstallArgs(a: Args): string[] {
  const misplaced = Object.keys(a.flags).filter((f) => !SERVICE_INSTALL_FLAGS.has(f))
  if (misplaced.length)
    throw new UsageError(
      `${misplaced.map((f) => `--${f}`).join(', ')} ${misplaced.length > 1 ? 'are not' : 'is not a'} \`service install\` flag${misplaced.length > 1 ? 's' : ''}. ` +
        `Start flags go after --, e.g.: tdsrv service install -- ${misplaced.map((f) => `--${f}${typeof a.flags[f] === 'string' ? ` ${a.flags[f]}` : ''}`).join(' ')}`
    )
  const startArgs = a._.slice(2)
  const parsed = parseArgs(startArgs)
  if (parsed._.length) throw new UsageError(`Unexpected start argument(s): ${parsed._.join(' ')}`)
  const unknown = Object.keys(parsed.flags).filter((f) => !START_FLAGS.has(f))
  if (unknown.length) throw new UsageError(`Unknown start flag(s): ${unknown.map((f) => `--${f}`).join(', ')}`)
  return has(parsed, 'read-only') ? startArgs : ['--read-only', ...startArgs]
}

/** The mode the installed service will actually run in. */
export function effectiveMode(cfg: ServerConfig, startArgs: string[]) {
  const p = parseArgs(startArgs)
  const env = p.flags.simulator ? 'simulator' : cfg.env
  const readOnly = cfg.readOnly || has(p, 'read-only')
  const host = typeof p.flags.host === 'string' ? p.flags.host : cfg.listen.host
  const port = typeof p.flags.port === 'string' ? Number(p.flags.port) : cfg.listen.port
  return { env, readOnly, readOnlyLocked: readOnly, host, port, insecure: p.flags.insecure === true }
}

/** The server the installed service runs: what its unit file says. Null when the config cannot be read (stop still works then). */
function serviceServer(configDir: string, m: ServiceManifest): ServerConfig | null {
  try {
    const unit = m.files.filter(existsSync).map((f) => readFileSync(f, 'utf8')).join('\n')
    return serverFor(loadConfig(configDir), /[\s>]--simulator[\s<]/.test(unit))
  } catch {
    return null
  }
}

function serviceSpec(a: Args, cfg: ServerConfig, configDir: string, system: boolean, installing: boolean): ServiceSpec {
  const platform = process.platform === 'darwin' ? 'darwin' : process.platform === 'linux' ? 'linux' : null
  if (!platform) throw new Error('Service install supports Linux (systemd) and macOS (launchd).')
  if (installing && system && process.getuid?.() !== 0) throw new Error('--system needs root (sudo).')
  const isBun = fromSource()
  const command = isBun ? [process.execPath, resolve(import.meta.dir, 'cli.ts')] : [process.execPath]
  return {
    platform,
    scope: system ? 'system' : 'user',
    command,
    ...(!system && !isBun && { command: [programFiles(programDir(cfg.dataDir)).run], own: { dir: programDir(cfg.dataDir), program: realpathSync(process.execPath) } }),
    configDir,
    dataDir: cfg.dataDir,
    home: homedir(),
    runAs: system ? (flag(a, 'user-name') ?? undefined) : undefined,
    startArgs: installing ? checkServiceInstallArgs(a) : []
  }
}

const runCmd = (cmd: string[]) => {
  const r = spawnSync(cmd[0], cmd.slice(1), { encoding: 'utf8' })
  return { code: r.status ?? 1, output: `${r.stdout ?? ''}${r.stderr ?? ''}${r.error ? r.error.message : ''}` }
}

async function cmdService(a: Args) {
  const sub = a._[1]
  const configDir = configDirOf(a)
  const uid = process.getuid?.() ?? 0
  if (sub === 'install') {
    const cfg = loadConfig(configDir)
    refuseWhileUpdating(configDir)
    const spec = serviceSpec(a, cfg, configDir, has(a, 'system'), true)
    const plan = planService(spec, uid)
    const installed = readManifest(configDir)
    // One that is there already gets this program, and keeps its start flags; others are only for a new one.
    if (installed?.scope === 'user' && spec.own && a._.length === 2 && !has(a, 'dry-run')) {
      const runs = serviceServer(configDir, installed) ?? cfg
      const previousPid = runtimeInfo(runs)?.pid
      moveService({ ...spec, own: spec.own }, installed, plan, runCmd)
      await waitForRestart(runs, performance.now() + 2 * RESTART_MS, previousPid)
      out(`The service now runs version ${VERSION} from ${spec.own.dir}, with the same settings and start flags as before, and updates itself from there.`)
      return sayLink(spec.own.dir)
    }
    const mode = effectiveMode(cfg, spec.startArgs)
    out(`Mode    ${mode.env === 'production' ? 'LIVE (real money)' : mode.env}${mode.readOnly ? ', read-only (locked)' : ', trading allowed'}, listening on ${mode.host}:${mode.port}${mode.insecure ? ' (--insecure)' : ''}`)
    out(`Data    ${serverFor(cfg, mode.env === 'simulator').dataDir}`)
    out(`Writes  ${plan.unitPath}`)
    out(`Runs    ${plan.install.map((c) => c.join(' ')).join('\n        ')}`)
    out('')
    out(plan.unitContent)
    if (has(a, 'dry-run')) return out('(dry run: nothing written)')
    if (spec.scope === 'user' && spec.platform === 'linux')
      out('Tip: to keep a user service running after you log out: sudo loginctl enable-linger $USER')
    const r = installService(spec, plan, runCmd)
    out(`Installed. Recorded in ${join(configDir, 'service.json')}.`)
    if (plan.logPath) out(`Logs: ${plan.logPath}`)
    if (spec.own) sayLink(spec.own.dir)
    return void r
  }
  if (sub === 'uninstall') {
    const r = uninstallService(configDir, runCmd)
    for (const c of r.ran) out(`Ran      ${c.join(' ')}`)
    if (r.stop === 'absent') out('Service was not loaded (nothing to stop).')
    for (const f of r.removed) out(`Removed  ${f}`)
    return
  }
  const m = readManifest(configDir)
  if (!m) throw new UsageError('No service installed. Run: tdsrv service install')
  const needsConfig = sub === 'start' || sub === 'restart' || (sub === 'logs' && m.platform === 'darwin')
  const cfg = needsConfig ? loadConfig(configDir) : defaultConfig(configDir)
  const plan = planService(serviceSpec(a, cfg, configDir, m.scope === 'system', false), uid)
  const cmds = { start: plan.start, stop: plan.stop, restart: plan.restart, status: plan.status, logs: plan.logs }[sub as 'start']
  if (!cmds) throw new UsageError('Usage: tdsrv service install|uninstall|start|stop|restart|status|logs')
  const runs = serviceServer(configDir, m)
  if (runs) sayWhich(runs)
  const restarting = sub === 'restart' ? runs ?? serverFor(cfg) : null
  const previousPid = restarting ? runtimeInfo(restarting)?.pid : undefined
  const deadline = performance.now() + RESTART_MS
  for (const c of cmds) {
    const r = spawnSync(c[0], c.slice(1), { stdio: 'inherit', timeout: restarting ? RESTART_MS : undefined })
    if (r.error && 'code' in r.error && r.error.code === 'ETIMEDOUT') throw new Error(RESTART_TIMEOUT)
    if (r.error) throw r.error
    if (r.status !== 0) {
      process.exitCode = r.status ?? 1
      return
    }
  }
  if (restarting) await waitForRestart(restarting, deadline, previousPid)
}

/** The `tdsrv` people type is a link to the program of the service, so that both are always the same version. */
function sayLink(dir: string) {
  const { program } = programFiles(dir)
  const typed = Bun.which('tdsrv')
  if (typed && realpathSync(typed) === realpathSync(program)) return
  out(`One thing is left, so that the tdsrv you type is the same one:\n  sudo ln -sf ${JSON.stringify(program)} ${typed ? JSON.stringify(typed) : '/usr/local/bin/tdsrv'}`)
}

async function cmdUpdate(a: Args) {
  if (has(a, 'check')) return checkOnly(out)
  const configDir = configDirOf(a)
  const m = readManifest(configDir)
  if (m?.scope === 'user') {
    const { dataDir } = loadConfig(configDir)
    const cannot = serviceCannot(m, dataDir)
    if (cannot) throw new UpdateError(cannot.why, cannot.fix)
    return updateService(programFiles(programDir(dataDir)), out)
  }
  return updateProgram(out, m || existsSync('/etc/tdsrv/service.json') ? 'Restart the service to use it: sudo tdsrv service restart.' : 'A server that runs keeps the old version until you start it again.')
}

function cmdVersion(a: Args) {
  out(VERSION)
  const configDir = configDirOf(a)
  if (!existsSync(join(configDir, CONFIG_FILE))) return
  try {
    const { dataDir, autoUpdate } = loadConfig(configDir)
    out(`Updates: ${updateReport(configDir, dataDir, autoUpdate).text}`)
  } catch (e) {
    out(`Updates: unknown (${(e as Error).message})`)
  }
}

// ------------------------------------------------------------------ main

export async function main(argv: string[]) {
  const a = parseArgs(argv)
  const cmd = a._[0]
  if (!cmd && has(a, 'version')) return out(VERSION)
  if (!cmd || cmd === 'help' || (has(a, 'help') && !cmd)) return out(HELP)
  if (has(a, 'help')) return out(HELP)
  checkArgs(a)
  switch (cmd) {
    case 'init':
      return cmdInit(a)
    case 'login':
      return cmdLogin(a)
    case 'logout':
      return cmdLogout(a)
    case 'start':
      return cmdStart(a)
    case 'pair':
      return cmdPair(a)
    case 'devices':
      return cmdDevices(a)
    case 'status':
      return cmdStatus(a)
    case 'doctor':
      return cmdDoctor(a)
    case 'service':
      return cmdService(a)
    case 'update':
      return cmdUpdate(a)
    case 'version':
      return cmdVersion(a)
    default:
      throw new UsageError(`Unknown command "${cmd}". Run: tdsrv help`)
  }
}

if (import.meta.main) {
  main(process.argv.slice(2)).catch((e) => {
    err(`tdsrv: ${(e as Error).message}`)
    if (e instanceof UpdateError && e.fix) err(`To do: ${e.fix}`)
    process.exit(e instanceof UsageError ? 2 : 1)
  })
}


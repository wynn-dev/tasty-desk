import { existsSync, mkdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { SERVICE_MANIFEST } from './paths'
import { placeProgram } from './update/files'

// systemd (Linux) and launchd (macOS) service files. Rendering is pure (golden
// tests); install/uninstall take a command runner so tests never touch the
// real service manager. Install records exactly what it created in
// <config>/service.json, and uninstall removes exactly that.

export type ServicePlatform = 'linux' | 'darwin'
export type ServiceScope = 'user' | 'system'

export interface ServiceSpec {
  platform: ServicePlatform
  scope: ServiceScope
  /** program + leading args, e.g. ['/usr/local/bin/tdsrv'] or ['/usr/bin/bun', '/opt/tdsrv/src/cli.ts'] */
  command: string[]
  /** the service gets a copy of `program` in a folder of its own, where it can update itself; `command` is the `tdsrv-service` in there */
  own?: { dir: string; program: string }
  configDir: string
  dataDir: string
  /** home directory of the account the service runs as */
  home: string
  /** system scope: account to run as (Linux User=, macOS UserName) */
  runAs?: string
  /** extra `start` flags, e.g. --insecure (kept visible in the unit file) */
  startArgs: string[]
}

export const SYSTEMD_NAME = 'tdsrv.service'
export const LAUNCHD_LABEL = 'dev.tastydesk.tdsrv'

/** Quote one systemd ExecStart argument. */
function sdQuote(a: string): string {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(a)) return a
  return `"${a.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\$/g, '$$$$').replace(/%/g, '%%')}"`
}

const xml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

export function startCommand(spec: ServiceSpec): string[] {
  return [...spec.command, 'start', '--config', spec.configDir, ...spec.startArgs]
}

/** An update ends in a restart, so it comes soon; and with 2 seconds between them systemd's limit (5 in 10 seconds) would give up for good. */
const RESTART_SOON = 'RestartSec=2'
const NO_START_LIMIT = 'StartLimitIntervalSec=0'

export function renderSystemdUnit(spec: ServiceSpec): string {
  const system = spec.scope === 'system'
  const lines = [
    '# Created by `tdsrv service install`. Remove with `tdsrv service uninstall`.',
    '[Unit]',
    'Description=Tasty Desk server (tdsrv)',
    'Documentation=https://github.com/wynn-dev/tasty-desk',
    'After=network-online.target',
    'Wants=network-online.target',
    NO_START_LIMIT,
    '',
    '[Service]',
    'Type=exec',
    `ExecStart=${startCommand(spec).map(sdQuote).join(' ')}`,
    'Restart=on-failure',
    RESTART_SOON,
    'UMask=0077',
    'NoNewPrivileges=yes'
  ]
  if (system) {
    if (spec.runAs) lines.push(`User=${spec.runAs}`)
    lines.push(
      'PrivateTmp=yes',
      'ProtectSystem=strict',
      'ProtectKernelTunables=yes',
      'ProtectControlGroups=yes',
      'RestrictSUIDSGID=yes',
      'LockPersonality=yes',
      `ReadWritePaths=${sdQuote(spec.configDir)} ${sdQuote(spec.dataDir)}`
    )
  }
  lines.push('', '[Install]', `WantedBy=${system ? 'multi-user.target' : 'default.target'}`, '')
  return lines.join('\n')
}

export function renderLaunchdPlist(spec: ServiceSpec, logPath: string): string {
  const args = startCommand(spec)
    .map((a) => `    <string>${xml(a)}</string>`)
    .join('\n')
  const user = spec.scope === 'system' && spec.runAs ? `  <key>UserName</key>\n  <string>${xml(spec.runAs)}</string>\n` : ''
  return `<?xml version="1.0" encoding="UTF-8"?>
<!-- Created by \`tdsrv service install\`. Remove with \`tdsrv service uninstall\`. -->
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LAUNCHD_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
${user}  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>Umask</key>
  <integer>63</integer>
  <key>StandardOutPath</key>
  <string>${xml(logPath)}</string>
  <key>StandardErrorPath</key>
  <string>${xml(logPath)}</string>
</dict>
</plist>
`
}

/**
 * The unit or plist of an earlier version, made to start `program` instead.
 * Everything else in it stays, whether tdsrv wrote it or its owner: start
 * flags such as --read-only, or `Environment=TASTY_FORCE_READONLY=1`. Null
 * when it isn't one of ours.
 */
export function changeProgram(unit: string, platform: ServicePlatform, program: string): string | null {
  if (platform === 'darwin') {
    const was = /(<key>ProgramArguments<\/key>\s*<array>\n)(?:\s*<string>[^<]*<\/string>\n)+?(\s*<string>start<\/string>\n)/
    return was.test(unit) ? unit.replace(was, (_, before, start) => `${before}    <string>${xml(program)}</string>\n${start}`) : null
  }
  const was = /^ExecStart=.*? start --config /gm
  if (unit.match(was)?.length !== 1) return null
  const changed = unit.replace(was, () => `ExecStart=${sdQuote(program)} start --config `).replace(/^RestartSec=5$/m, RESTART_SOON)
  return changed.includes('StartLimitIntervalSec') ? changed : changed.replace(/^\[Unit\]$/m, `[Unit]\n${NO_START_LIMIT}`)
}

export interface ServicePlan {
  /** the file install writes */
  unitPath: string
  unitContent: string
  /** where logs go (launchd) or how to read them (systemd) */
  logPath?: string
  install: string[][]
  /** after the unit file changed: read it again and restart */
  reload: string[][]
  uninstall: string[][]
  start: string[][]
  stop: string[][]
  restart: string[][]
  status: string[][]
  logs: string[][]
}

export function planService(spec: ServiceSpec, uid: number): ServicePlan {
  if (spec.platform === 'linux') {
    const user = spec.scope === 'user'
    const unitPath = user ? join(spec.home, '.config', 'systemd', 'user', SYSTEMD_NAME) : `/etc/systemd/system/${SYSTEMD_NAME}`
    const sc = (...a: string[]) => (user ? ['systemctl', '--user', ...a] : ['systemctl', ...a])
    return {
      unitPath,
      unitContent: renderSystemdUnit(spec),
      install: [sc('daemon-reload'), sc('enable', '--now', SYSTEMD_NAME)],
      reload: [sc('daemon-reload'), sc('restart', SYSTEMD_NAME)],
      uninstall: [sc('disable', '--now', SYSTEMD_NAME), sc('daemon-reload')],
      start: [sc('start', SYSTEMD_NAME)],
      stop: [sc('stop', SYSTEMD_NAME)],
      restart: [sc('restart', SYSTEMD_NAME)],
      status: [sc('status', '--no-pager', SYSTEMD_NAME)],
      logs: [user ? ['journalctl', '--user', '-u', SYSTEMD_NAME, '-n', '200', '-f'] : ['journalctl', '-u', SYSTEMD_NAME, '-n', '200', '-f']]
    }
  }
  const user = spec.scope === 'user'
  const unitPath = user ? join(spec.home, 'Library', 'LaunchAgents', `${LAUNCHD_LABEL}.plist`) : `/Library/LaunchDaemons/${LAUNCHD_LABEL}.plist`
  const logPath = join(spec.dataDir, 'tdsrv.log')
  const domain = user ? `gui/${uid}` : 'system'
  return {
    unitPath,
    unitContent: renderLaunchdPlist(spec, logPath),
    logPath,
    install: [['launchctl', 'bootstrap', domain, unitPath]],
    // `bootout` answers before the server has ended, and until then `bootstrap` refuses.
    reload: [['launchctl', 'bootout', `${domain}/${LAUNCHD_LABEL}`], ['sh', '-c', `for i in 1 2 3 4 5 6 7 8 9 10; do launchctl bootstrap ${domain} "$1" 2>/dev/null && exit; sleep 1; done; launchctl bootstrap ${domain} "$1"`, 'sh', unitPath]],
    uninstall: [['launchctl', 'bootout', `${domain}/${LAUNCHD_LABEL}`]],
    start: [['launchctl', 'kickstart', `${domain}/${LAUNCHD_LABEL}`]],
    stop: [['launchctl', 'kill', 'SIGTERM', `${domain}/${LAUNCHD_LABEL}`]],
    restart: [['launchctl', 'kickstart', '-k', `${domain}/${LAUNCHD_LABEL}`]],
    status: [['launchctl', 'print', `${domain}/${LAUNCHD_LABEL}`]],
    logs: [['tail', '-n', '200', '-f', logPath]]
  }
}

export interface ServiceManifest {
  version: 1
  platform: ServicePlatform
  scope: ServiceScope
  /** files install created (and uninstall removes) */
  files: string[]
  /** directories install created that were empty before */
  dirs: string[]
  uninstall: string[][]
  installedAt: string
  /** the folder the service runs its program from and can replace it in; services from before 0.2.7 have none */
  programDir?: string
}

export type Runner = (cmd: string[]) => { code: number; output: string }

export interface InstallResult {
  manifest: ServiceManifest
  ran: string[][]
}

export function manifestPath(configDir: string) {
  return join(configDir, SERVICE_MANIFEST)
}

export function readManifest(configDir: string): ServiceManifest | null {
  const p = manifestPath(configDir)
  if (!existsSync(p)) return null
  return JSON.parse(readFileSync(p, 'utf8')) as ServiceManifest
}

/** Write the unit, run the enable commands, and record what was created. */
export function installService(spec: ServiceSpec, plan: ServicePlan, run: Runner): InstallResult {
  if (readManifest(spec.configDir)) throw new Error('A service is already installed. Run `tdsrv service uninstall` first.')
  if (existsSync(plan.unitPath)) throw new Error(`${plan.unitPath} already exists and was not created by tdsrv; not overwriting it.`)
  const dirs: string[] = []
  let d = dirname(plan.unitPath)
  const missing: string[] = []
  while (!existsSync(d)) {
    missing.unshift(d)
    d = dirname(d)
  }
  for (const m of missing) {
    mkdirSync(m, { mode: 0o755 })
    dirs.push(m)
  }
  if (spec.own) placeProgram(spec.own.program, spec.own.dir)
  writeFileSync(plan.unitPath, plan.unitContent, { mode: 0o644 })
  const manifest: ServiceManifest = {
    version: 1,
    platform: spec.platform,
    scope: spec.scope,
    files: [plan.unitPath, ...(spec.own ? spec.command : [])],
    dirs: dirs.reverse(),
    uninstall: plan.uninstall,
    installedAt: new Date().toISOString(),
    ...(spec.own && { programDir: spec.own.dir })
  }
  writeFileSync(manifestPath(spec.configDir), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 })
  const ran: string[][] = []
  for (const cmd of plan.install) {
    ran.push(cmd)
    const r = run(cmd)
    if (r.code !== 0) throw new Error(`${cmd.join(' ')} failed (${r.code}): ${r.output.trim()}\nThe unit file is in place; fix the problem and run \`tdsrv service start\`, or \`tdsrv service uninstall\`.`)
  }
  return { manifest, ran }
}

/**
 * An installed user service gets this program, in a folder where it can update
 * itself from then on. Cut off anywhere, it can be run again.
 */
export function moveService(spec: ServiceSpec & { own: NonNullable<ServiceSpec['own']> }, m: ServiceManifest, plan: ServicePlan, run: Runner) {
  const unit = readFileSync(plan.unitPath, 'utf8')
  const changed = changeProgram(unit, spec.platform, spec.command[0])
  if (changed === null) throw new Error(`${plan.unitPath} is not as tdsrv wrote it, so it was left alone. Run \`tdsrv service uninstall\` and then \`tdsrv service install\` with the start flags you want.`)
  placeProgram(spec.own.program, spec.own.dir)
  const replace = (path: string, text: string, mode: number) => {
    writeFileSync(`${path}.tmp`, text, { mode })
    renameSync(`${path}.tmp`, path)
  }
  replace(plan.unitPath, changed, 0o644)
  replace(manifestPath(spec.configDir), `${JSON.stringify({ ...m, files: [plan.unitPath, ...spec.command], programDir: spec.own.dir }, null, 2)}\n`, 0o600)
  for (const cmd of plan.reload) {
    const r = run(cmd)
    // Not loaded is as good as unloaded.
    if (r.code !== 0 && !(cmd.includes('bootout') && ABSENT.test(r.output))) throw new Error(`${cmd.join(' ')} failed (${r.code}): ${r.output.trim()}\nThe service is changed; start it with: tdsrv service start`)
  }
}

/** Output of a stop command that means "there was nothing to stop". */
const ABSENT = /not loaded|no such process|could not find|not found|does not exist|no such file|unit .* not|not running|service is not loaded/i

export interface UninstallResult {
  removed: string[]
  ran: string[][]
  /** whether the service was stopped, or was not there to begin with */
  stop: 'stopped' | 'absent'
}

/**
 * Stop and remove exactly what install created. If stopping fails for a
 * reason other than "not loaded", nothing is removed: the unit file and
 * service.json stay so the user can fix it and retry (or remove by hand).
 */
export function uninstallService(configDir: string, run: Runner): UninstallResult {
  const m = readManifest(configDir)
  if (!m) throw new Error('No service installed by tdsrv (no service.json in the config directory).')
  const ran: string[][] = []
  let stop: UninstallResult['stop'] = 'stopped'
  for (const cmd of m.uninstall) {
    ran.push(cmd)
    const r = run(cmd)
    if (r.code === 0) continue
    if (ABSENT.test(r.output)) {
      stop = 'absent'
      continue
    }
    throw new Error(
      `${cmd.join(' ')} failed (${r.code}): ${r.output.trim() || 'no output'}\n` +
        `Nothing was removed. The service may still be running. Kept: ${m.files.join(', ')} and ${manifestPath(configDir)}.\n` +
        `Stop it yourself (${m.uninstall.map((c) => c.join(' ')).join('; ')}), then run \`tdsrv service uninstall\` again.`
    )
  }
  const removed: string[] = []
  for (const f of m.files) {
    if (existsSync(f)) {
      rmSync(f)
      removed.push(f)
    }
  }
  for (const d of m.dirs) {
    try {
      rmdirSync(d)
      removed.push(d)
    } catch {
      /* not empty any more: leave it */
    }
  }
  rmSync(manifestPath(configDir), { force: true })
  return { removed, ran, stop }
}

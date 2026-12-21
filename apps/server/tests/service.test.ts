import { describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { installService, planService, readManifest, renderLaunchdPlist, renderSystemdUnit, uninstallService, type ServiceSpec } from '../src/service'

const golden = (name: string) => readFileSync(join(import.meta.dir, 'golden', name), 'utf8')
const UPDATE = process.env.UPDATE_GOLDEN === '1'

function check(name: string, actual: string) {
  if (UPDATE) writeFileSync(join(import.meta.dir, 'golden', name), actual)
  expect(actual).toBe(golden(name))
}

const linuxUser: ServiceSpec = {
  platform: 'linux',
  scope: 'user',
  command: ['/usr/local/bin/tdsrv'],
  configDir: '/home/ada/.config/tdsrv',
  dataDir: '/home/ada/.local/share/tdsrv',
  home: '/home/ada',
  startArgs: []
}

describe('service files (golden)', () => {
  it('systemd user unit', () => check('tdsrv-user.service', renderSystemdUnit(linuxUser)))

  it('systemd system unit, hardened, with extra start flags', () =>
    check(
      'tdsrv-system.service',
      renderSystemdUnit({
        ...linuxUser,
        scope: 'system',
        configDir: '/etc/tdsrv',
        dataDir: '/var/lib/tdsrv',
        home: '/root',
        runAs: 'tdsrv',
        startArgs: ['--allow-private-http']
      })
    ))

  it('launchd user agent', () =>
    check(
      'dev.tastydesk.tdsrv.plist',
      renderLaunchdPlist(
        {
          platform: 'darwin',
          scope: 'user',
          command: ['/Users/ada/bin/tdsrv'],
          configDir: '/Users/ada/Library/Application Support/tdsrv',
          dataDir: '/Users/ada/Library/Application Support/tdsrv/data',
          home: '/Users/ada',
          startArgs: []
        },
        '/Users/ada/Library/Application Support/tdsrv/data/tdsrv.log'
      )
    ))

  it('quotes paths with spaces for systemd', () => {
    const u = renderSystemdUnit({ ...linuxUser, configDir: '/srv/my desk' })
    expect(u).toContain('ExecStart=/usr/local/bin/tdsrv start --config "/srv/my desk"')
  })
})

describe('install and uninstall', () => {
  for (const platform of ['linux', 'darwin'] as const) {
    it(`${platform}: writes the unit, runs the enable commands, removes exactly what it created`, () => {
      const root = mkdtempSync(join(tmpdir(), 'tdsrv-svc-'))
      try {
        const home = join(root, 'home')
        const configDir = join(root, 'cfg')
        mkdirSync(home)
        mkdirSync(configDir)
        const spec: ServiceSpec = { platform, scope: 'user', command: ['/opt/tdsrv'], configDir, dataDir: join(root, 'data'), home, startArgs: [] }
        const plan = planService(spec, 501)
        expect(plan.unitPath.startsWith(home)).toBe(true)
        const ran: string[][] = []
        const runner = (cmd: string[]) => (ran.push(cmd), { code: 0, output: '' })
        installService(spec, plan, runner)
        expect(readFileSync(plan.unitPath, 'utf8')).toBe(plan.unitContent)
        expect(ran).toEqual(plan.install)
        if (platform === 'linux') expect(ran[1]).toEqual(['systemctl', '--user', 'enable', '--now', 'tdsrv.service'])
        else expect(ran[0]).toEqual(['launchctl', 'bootstrap', 'gui/501', plan.unitPath])
        expect(readManifest(configDir)?.files).toEqual([plan.unitPath])
        // A second install refuses instead of overwriting.
        expect(() => installService(spec, plan, runner)).toThrow(/already installed/)
        // A file we did not create is never overwritten or removed.
        const sibling = join(plan.unitPath, '..', 'other.service')
        writeFileSync(sibling, 'keep')
        const r = uninstallService(configDir, runner)
        expect(r.removed[0]).toBe(plan.unitPath)
        expect(existsSync(plan.unitPath)).toBe(false)
        expect(readFileSync(sibling, 'utf8')).toBe('keep')
        expect(readManifest(configDir)).toBeNull()
        expect(() => uninstallService(configDir, runner)).toThrow(/No service installed/)
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    })
  }

  it('refuses to overwrite a unit file it did not create', () => {
    const root = mkdtempSync(join(tmpdir(), 'tdsrv-svc-'))
    try {
      const spec: ServiceSpec = { ...linuxUser, home: root, configDir: root, dataDir: root }
      const plan = planService(spec, 1000)
      mkdirSync(join(plan.unitPath, '..'), { recursive: true })
      writeFileSync(plan.unitPath, 'mine')
      expect(() => installService(spec, plan, () => ({ code: 0, output: '' }))).toThrow(/not created by tdsrv/)
      expect(readFileSync(plan.unitPath, 'utf8')).toBe('mine')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

import { describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { changeProgram, installService, moveService, planService, readManifest, renderLaunchdPlist, renderSystemdUnit, uninstallService, type ServiceSpec } from '../src/service'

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

describe('a service that updates itself', () => {
  const setup = (platform: 'linux' | 'darwin') => {
    const root = mkdtempSync(join(tmpdir(), 'tdsrv-svc-'))
    const [home, configDir, dataDir, program] = ['home', 'cfg', 'data dir', 'downloaded'].map((d) => join(root, d))
    for (const d of [home, configDir, dataDir]) mkdirSync(d)
    writeFileSync(program, 'the new program', { mode: 0o755 })
    const old: ServiceSpec = { platform, scope: 'user', command: ['/usr/local/bin/tdsrv'], configDir, dataDir, home, startArgs: ['--read-only', '--port', '9000'] }
    const dir = join(dataDir, 'bin')
    const own: ServiceSpec & { own: NonNullable<ServiceSpec['own']> } = { ...old, startArgs: ['--read-only'], command: [join(dir, 'tdsrv-service')], own: { dir, program } }
    const ran: string[][] = []
    return { root, configDir, dir, old, own, ran, run: (cmd: string[]) => (ran.push(cmd), { code: 0, output: '' }) }
  }

  for (const platform of ['linux', 'darwin'] as const) {
    it(`${platform}: a new one runs from a folder of its own; uninstall leaves the program there`, () => {
      const t = setup(platform)
      const plan = planService(t.own, 501)
      installService(t.own, plan, t.run)
      expect(readFileSync(join(t.dir, 'tdsrv'), 'utf8')).toBe('the new program')
      expect(readFileSync(plan.unitPath, 'utf8')).toContain(join(t.dir, 'tdsrv-service'))
      expect(readManifest(t.configDir)).toMatchObject({ programDir: t.dir })
      uninstallService(t.configDir, t.run)
      expect([existsSync(join(t.dir, 'tdsrv-service')), existsSync(join(t.dir, 'tdsrv')), existsSync(plan.unitPath)]).toEqual([false, true, false])
      rmSync(t.root, { recursive: true })
    })

    it(`${platform}: one of an earlier version is moved there, with its start flags and what its owner wrote into it`, () => {
      const t = setup(platform)
      const plan = planService(t.old, 501)
      installService(t.old, plan, t.run)
      const mark = platform === 'linux' ? 'UMask=0077' : '<key>Umask</key>'
      writeFileSync(plan.unitPath, readFileSync(plan.unitPath, 'utf8').replace(mark, `Environment=TASTY_FORCE_READONLY=1\n${mark}`))
      t.ran.length = 0
      // Twice: the first may have been cut off.
      for (let i = 0; i < 2; i++) moveService(t.own, readManifest(t.configDir)!, planService(t.own, 501), t.run)
      const unit = readFileSync(plan.unitPath, 'utf8')
      const same = planService({ ...t.own, startArgs: t.old.startArgs }, 501).unitContent.replace(mark, `Environment=TASTY_FORCE_READONLY=1\n${mark}`)
      const lines = (s: string) => s.split('\n').sort()
      expect(lines(unit)).toEqual(lines(same))
      expect(t.ran.slice(0, 2)).toEqual(plan.reload)
      expect(readManifest(t.configDir)).toMatchObject({ programDir: t.dir, files: [plan.unitPath, join(t.dir, 'tdsrv-service')], uninstall: plan.uninstall })
      rmSync(t.root, { recursive: true })
    })
  }

  it('leaves a unit alone that it does not know', () => {
    expect(changeProgram('[Service]\nExecStart=/usr/bin/docker run tdsrv\n', 'linux', '/x')).toBeNull()
    expect(changeProgram('<plist></plist>', 'darwin', '/x')).toBeNull()
  })

  it('says why a service cannot update itself, and the command that helps', async () => {
    const { serviceCannot } = await import('../src/update/command')
    const run = Object.getOwnPropertyDescriptor(process, 'execPath')!
    Object.defineProperty(process, 'execPath', { value: '/usr/local/bin/tdsrv', configurable: true })
    try {
      const m = { version: 1 as const, platform: 'linux' as const, scope: 'user' as const, files: [], dirs: [], uninstall: [], installedAt: '' }
      expect(serviceCannot(null, '/data')?.fix).toBe('tdsrv update')
      expect(serviceCannot({ ...m, scope: 'system' }, '/data')?.fix).toBe('sudo tdsrv update && sudo tdsrv service restart')
      expect(serviceCannot(m, '/data')?.fix).toBe('tdsrv service install')
      expect(serviceCannot({ ...m, programDir: '/other/bin' }, '/data')?.fix).toBe('tdsrv service install')
      expect(serviceCannot({ ...m, programDir: '/data/bin' }, '/data')).toBeUndefined()
    } finally {
      Object.defineProperty(process, 'execPath', run)
    }
  })
})

describe('uninstall when stopping fails (finding #23)', () => {
  const setup = () => {
    const root = mkdtempSync(join(tmpdir(), 'tdsrv-svc-'))
    const home = join(root, 'home')
    const configDir = join(root, 'cfg')
    mkdirSync(home)
    mkdirSync(configDir)
    const spec: ServiceSpec = { platform: 'linux', scope: 'user', command: ['/opt/tdsrv'], configDir, dataDir: join(root, 'data'), home, startArgs: [] }
    const plan = planService(spec, 501)
    installService(spec, plan, () => ({ code: 0, output: '' }))
    return { root, configDir, plan }
  }

  it('keeps the unit and service.json when the stop really failed', () => {
    const { root, configDir, plan } = setup()
    try {
      expect(() => uninstallService(configDir, () => ({ code: 1, output: 'Failed to connect to bus: Permission denied' }))).toThrow(/Nothing was removed/)
      expect(existsSync(plan.unitPath)).toBe(true)
      expect(readManifest(configDir)).not.toBeNull()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('can uninstall from the manifest even if the config is broken', async () => {
    const { main } = await import('../src/cli')
    const { root, configDir, plan } = setup()
    try {
      writeFileSync(join(configDir, 'config.json'), '{')
      writeFileSync(join(configDir, 'service.json'), JSON.stringify({ ...readManifest(configDir), uninstall: [] }))
      await main(['service', 'uninstall', '--config', configDir])
      expect(existsSync(plan.unitPath)).toBe(false)
      expect(readManifest(configDir)).toBeNull()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('removes everything when the service was simply not loaded', () => {
    const { root, configDir, plan } = setup()
    try {
      const r = uninstallService(configDir, () => ({ code: 5, output: 'Failed to disable unit: Unit file tdsrv.service does not exist.' }))
      expect(r.stop).toBe('absent')
      expect(existsSync(plan.unitPath)).toBe(false)
      expect(readManifest(configDir)).toBeNull()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('service install arguments (finding #22)', () => {
  it('refuses start flags placed before -- instead of dropping them', async () => {
    const { checkServiceInstallArgs, effectiveMode, parseArgs } = await import('../src/cli')
    expect(() => checkServiceInstallArgs(parseArgs(['service', 'install', '--insecure']))).toThrow(/after --/)
    expect(() => checkServiceInstallArgs(parseArgs(['service', 'install', '--', '--bogus']))).toThrow(/Unknown start flag/)
    const args = checkServiceInstallArgs(parseArgs(['service', 'install', '--system', '--', '--read-only', '--port', '9000']))
    expect(args).toEqual(['--read-only', '--port', '9000'])
    const { defaultConfig } = await import('../src/config')
    expect(effectiveMode(defaultConfig('/tmp/x', { env: 'production' }), args)).toMatchObject({ env: 'production', readOnly: true, port: 9000 })
  })
})

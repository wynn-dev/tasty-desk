// The server's update as it really happens, on Linux in a container of its own:
//
//   bun apps/server/scripts/tryUpdate.ts <tdsrv-linux-x64 of a release before updates, like 0.2.5> [database size in MB]
//
// That server is installed as a systemd user service, moved with the commands
// of the README, updated by itself, by `tdsrv update` and by the app's button,
// and given versions that are broken, while a client keeps sending orders to
// the simulator. The releases are made here, signed with a key made for it.
// Needs Docker. Nothing of this computer's own tdsrv is used: the container has
// its own user, folders, ports and network.
import { spawnSync } from 'node:child_process'
import { createHash, createPrivateKey, generateKeyPairSync } from 'node:crypto'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Database } from 'bun:sqlite'
import { TastyDeskClient, generateDeviceKey, softwareSigner, type ServerUpdate } from '@tasty-desk/protocol'
import { marketsClosed } from '../src/update/hours'
import { RELEASE_KEY } from '../src/version'
import { publicHalf, signSums } from './sign-release'

const PORT = 7555
const GITHUB = 7556
/** What they do instead of starting. Both spoil the database first, which a real one would only do by mistake. */
const SPOIL = 'for db in "$TDSRV_SERVICE_DIR"/../tdsrv.db "$TDSRV_SERVICE_DIR"/../simulator/tdsrv.db; do [ ! -e "$db" ] || echo spoiled > "$db"; done'
const BROKEN = { '0.9.3': `${SPOIL}\necho "this version is broken" >&2; exit 1`, '0.9.4': `${SPOIL}\nexec sleep 1000` }

if (process.argv[2] === '--inside') await inside(Number(process.argv[3]))
else host(resolve(process.argv[2] ?? ''), Number(process.argv[3] ?? 200))

function sh(cmd: string[], o: { quiet?: boolean; input?: string; cwd?: string } = {}) {
  const r = spawnSync(cmd[0], cmd.slice(1), { stdio: [o.input === undefined ? 'inherit' : 'pipe', o.quiet ? 'pipe' : 'inherit', 'inherit'], input: o.input, encoding: 'utf8', cwd: o.cwd })
  if (r.status !== 0) throw new Error(`${cmd.join(' ')} ended with ${r.status}`)
  return r.stdout ?? ''
}

// ------------------------------------------------------------ on this computer: builds and the container

function host(before: string, megabytes: number) {
  if (!existsSync(before) || !statSync(before).isFile()) throw new Error('Name the tdsrv-linux-x64 of a release from before updates.')
  const repo = resolve(import.meta.dir, '../../..')
  const dir = mkdtempSync(join(tmpdir(), 'td-try-update-'))
  const name = `td-try-update-${process.pid}`
  try {
    const { privateKey } = generateKeyPairSync('ed25519')
    copyFileSync(before, join(dir, 'before'))
    for (const version of ['0.9.1', '0.9.2', '0.9.5']) {
      const define = JSON.stringify({ version, api: `http://127.0.0.1:${GITHUB}/releases`, key: publicHalf(privateKey) })
      mkdirSync(join(dir, version))
      sh([process.execPath, 'build', '--compile', '--minify', '--target=bun-linux-x64', `--define=TDSRV_TEST_BUILD=${define}`, 'src/cli.ts', 'src/jobs/worker.ts', '--outfile', join(dir, version, 'tdsrv-linux-x64')], { quiet: true, cwd: join(repo, 'apps/server') })
    }
    for (const [version, start] of Object.entries(BROKEN)) {
      mkdirSync(join(dir, version))
      writeFileSync(join(dir, version, 'tdsrv-linux-x64'), `#!/bin/sh\nif [ "$1" = --version ]; then echo ${version}; exit; fi\n${start}\n`, { mode: 0o755 })
    }
    writeFileSync(join(dir, 'key.pem'), privateKey.export({ format: 'pem', type: 'pkcs8' }))
    copyFileSync(process.execPath, join(dir, 'bun'))
    chmodSync(dir, 0o755)
    sh(['docker', 'build', '-q', '-t', 'td-try-update', '-'], {
      input: `FROM debian:13-slim
RUN apt-get update && apt-get install -y --no-install-recommends systemd systemd-sysv dbus-user-session libpam-systemd sudo ca-certificates curl && useradd -m -s /bin/bash desk && echo 'desk ALL=(ALL) NOPASSWD: ALL' > /etc/sudoers.d/desk && mkdir -p /var/lib/systemd/linger && touch /var/lib/systemd/linger/desk
CMD ["/sbin/init"]\n`
    })
    sh(['docker', 'run', '-d', '--name', name, '--privileged', '--cgroupns=private', '--tmpfs', '/run', '-v', `${repo}:/repo:ro`, '-v', `${dir}:/try:ro`, 'td-try-update'], { quiet: true })
    const as = (cmd: string[]) => ['docker', 'exec', '-u', 'desk', '-w', '/home/desk', '-e', 'HOME=/home/desk', '-e', 'XDG_RUNTIME_DIR=/run/user/1000', '-e', 'TZ=America/New_York', name, ...cmd]
    for (let i = 0; spawnSync('docker', as(['systemctl', '--user', 'is-system-running']).slice(1), { encoding: 'utf8' }).stdout.trim() !== 'running'; i++) {
      if (i > 100) throw new Error('systemd does not come up in the container')
      Bun.sleepSync(200)
    }
    const r = spawnSync('docker', as(['/try/bun', '/repo/apps/server/scripts/tryUpdate.ts', '--inside', String(megabytes)]).slice(1), { stdio: 'inherit' })
    process.exitCode = r.status ?? 1
  } finally {
    spawnSync('docker', ['rm', '-f', name])
    rmSync(dir, { recursive: true, force: true })
  }
}

// ------------------------------------------------------------ in the container: the user, the app and GitHub

async function inside(megabytes: number) {
  const say = (s: string) => console.log(`\n== ${s}`)
  const check = (what: string, ok: unknown) => {
    console.log(`${ok ? 'ok  ' : 'FAIL'}  ${what}`)
    if (!ok) {
      spawnSync('journalctl', ['--user', '-u', 'tdsrv', '-n', '60', '--no-pager'], { stdio: 'inherit' })
      process.exit(1)
    }
  }
  const run = async (cmd: string) => {
    console.log(`$ ${cmd}`)
    const p = Bun.spawn(['sh', '-c', `exec 2>&1; ${cmd}`], { stdin: 'ignore' })
    const text = await new Response(p.stdout).text()
    console.log(text.trim().replace(/^/gm, '  '))
    return { ok: (await p.exited) === 0, text }
  }
  const until = async <T>(what: string, seconds: number, f: () => T | Promise<T>): Promise<NonNullable<T>> => {
    for (const end = performance.now() + seconds * 1000; performance.now() < end; await Bun.sleep(50)) {
      const v = await Promise.resolve(f()).catch(() => undefined)
      if (v) return v
    }
    check(`${what} within ${seconds} seconds`, false)
    throw new Error()
  }

  // GitHub: the releases in `out` are the ones that are published.
  const key = createPrivateKey(readFileSync('/try/key.pem'))
  let out: string[] = []
  const files = (v: string): Record<string, Uint8Array | string> => {
    const program = readFileSync(`/try/${v}/tdsrv-linux-x64`)
    const { sums, signature } = signSums(`${createHash('sha256').update(program).digest('hex')}  tdsrv-linux-x64\n`, v, key)
    return { 'tdsrv-linux-x64': program, SHA256SUMS: sums, 'SHA256SUMS.sig': signature }
  }
  const github = Bun.serve({
    port: GITHUB,
    hostname: '127.0.0.1',
    fetch(req): Response {
      const [, v, name] = new URL(req.url).pathname.split('/')
      if (v === 'releases') return Response.json(out.map((v) => ({ tag_name: `v${v}`, draft: false, prerelease: false, assets: Object.entries(files(v)).map(([name, d]) => ({ name, size: d.length, browser_download_url: `http://127.0.0.1:${GITHUB}/${v}/${name}` })) })))
      return new Response(files(v)[name] as BodyInit)
    }
  })

  say('A server from before updates, as a user service, with a paired device and a large database')
  await run('sudo install -m 755 /try/before /usr/local/bin/tdsrv && tdsrv version')
  await run(`tdsrv init --env simulator --no-read-only --port ${PORT} --yes`)
  // Enough for a client that never stops.
  await run(`sed -i 's/"orderActionsPerMinute": [0-9]*/"orderActionsPerMinute": 100000/' ~/.config/tdsrv/config.json && grep orderActions ~/.config/tdsrv/config.json`)
  await run('tdsrv service install -- --allow-private-http')
  // The installer of that version locks a new service in read-only mode; this owner wants orders.
  await run(`sed -i 's/ --read-only//' ~/.config/systemd/user/tdsrv.service && systemctl --user daemon-reload && tdsrv service restart`)
  const data = '/home/desk/.local/share/tdsrv'
  const bin = `${data}/bin`
  const dbPath = existsSync(`${data}/simulator/tdsrv.db`) ? `${data}/simulator/tdsrv.db` : `${data}/tdsrv.db`
  {
    const db = new Database(dbPath)
    db.exec('PRAGMA busy_timeout = 10000; CREATE TABLE filler (x BLOB)')
    const add = db.prepare('INSERT INTO filler VALUES (randomblob(1000000))')
    for (let i = 0; i < megabytes; i++) add.run()
    db.close()
  }
  const url = `http://127.0.0.1:${PORT}`
  const pairing = JSON.parse((await run('tdsrv pair --permissions read,preview,trade,modify --json 2>/dev/null')).text)
  const k = await generateDeviceKey()
  const signer = await softwareSigner(k.privateKeyPkcs8, k.publicKey)
  const first = new TastyDeskClient({ url, signer, client: { name: 'try', version: '1', platform: 'test' } })
  const device = await first.pair(pairing.code, 'App')
  first.close()
  const app = new TastyDeskClient({ url, signer, deviceId: device.id, client: { name: 'try', version: '1', platform: 'test' } })
  app.connect()
  const updates: ServerUpdate[] = []
  app.on('serverUpdate', (u) => void updates.push(u))

  // The app sends one order after another, all the time, and notes what it is told of each.
  const told = new Map<string, string>()
  let sending = true
  const sendOrders = async () => {
    while (sending) {
      await Bun.sleep(30)
      const order = { orderType: 'Limit' as const, timeInForce: 'Day' as const, price: 1, priceEffect: 'Debit' as const, legs: [{ instrumentType: 'Equity' as const, symbol: 'AAPL', quantity: 1, action: 'Buy to Open' as const }] }
      const i = await app.preview({ accountNumber: '5WT00001', order }).catch(() => null)
      if (i) told.set(i.id, await app.submitIntent({ intentId: i.id, accountNumber: '5WT00001' }).then((r) => r.outcome, (e: Error) => `error: ${e.message}`))
    }
  }
  let orders = sendOrders()
  /** Restarts by hand don't ask whether an order is on its way: not while one is. */
  const withoutOrders = async (f: () => Promise<unknown>) => {
    sending = false
    await orders
    await f()
    sending = true
    orders = sendOrders()
  }
  const accepted = () => [...told.values()].filter((o) => o === 'accepted').length
  const more = async (n: number) => {
    const now = accepted()
    await until(`${n} more orders are accepted`, 60, () => accepted() >= now + n)
  }

  // Nobody can work with the server from the first request it does not answer to the next one it does.
  let gap = 0
  let gapSince: number | undefined
  setInterval(async () => {
    const at = performance.now()
    const up = await fetch(url, { signal: AbortSignal.timeout(1000) }).then((r) => r.status === 200, () => false)
    if (!up) gapSince ??= at
    else if (gapSince !== undefined) {
      gap = (performance.now() - gapSince) / 1000
      gapSince = undefined
    }
  }, 50)
  const kept = () => {
    const db = new Database(dbPath, { readonly: true })
    const r = {
      devices: db.query('SELECT id, permissions FROM devices').all(),
      filler: (db.query('SELECT count(*) n FROM filler').get() as { n: number }).n,
      // One line for each time an order was handed to the broker: "place <account> <intent>".
      sends: Object.fromEntries((db.query("SELECT args, count(*) n FROM audit WHERE action = 'orders.submit' AND outcome != 'denied' GROUP BY args").all() as { args: string; n: number }[]).map((x) => [x.args.split(' ').at(-1), x.n]))
    }
    db.close()
    return r
  }
  const running = async () => ((await (await fetch(`${url}/healthz`)).json()) as { version: string }).version
  const before = kept()
  /** No order is lost or was sent twice, and everything else is as it was. */
  const same = async (version: string) => {
    await until('the app is connected again', 60, () => app.call('server.info' as never).then(() => true, (e: { code?: string }) => e.code !== 'not_connected' && e.code !== 'connection_lost'))
    await more(20)
    check(`version ${version} runs`, (await running()) === version)
    const now = kept()
    check('the paired device, its permissions and the data are there', JSON.stringify(now.devices) === JSON.stringify(before.devices) && now.filler === megabytes)
    const done = [...told]
    const lost = done.filter(([id, o]) => (o === 'accepted') !== (now.sends[id] === 1) && !o.startsWith('error'))
    const twice = Object.entries(now.sends).filter(([, n]) => n !== 1)
    check(`${done.length} orders so far: every accepted one is recorded once (${accepted()}), none twice, none forgotten`, !lost.length && !twice.length)
    check('no answer was lost', !done.some(([, o]) => o.includes('lost') || o === 'unknown'))
    const errors = done.filter(([, o]) => o !== 'accepted')
    const sentAnyway = errors.filter(([id]) => now.sends[id])
    console.log(`      not accepted: ${errors.length}${errors.length ? ` (${[...new Set(errors.map(([, o]) => o))].join(' | ').slice(0, 400)})` : ''}, of which went out: ${sentAnyway.length}`)
    console.log(`      nobody could use the server for ${gap.toFixed(1)} seconds`)
  }
  await more(20)

  say('The commands from the README, once: the service moves to where it can update itself')
  out = ['0.9.1']
  const once = readFileSync('/repo/README.md', 'utf8').match(/^\(\ncase .*?^\)$/ms)?.[0] ?? ''
  const at = 'https://github.com/wynn-dev/tasty-desk/releases/latest/download'
  check('the README has them', once.includes(at) && once.includes(RELEASE_KEY))
  await withoutOrders(() => run(once.replace(at, `http://127.0.0.1:${GITHUB}/0.9.1`).replace(RELEASE_KEY, publicHalf(key))))
  check('its start flags stayed', readFileSync('/home/desk/.config/systemd/user/tdsrv.service', 'utf8').includes(`ExecStart=${bin}/tdsrv-service start --config /home/desk/.config/tdsrv --allow-private-http\n`))
  await same('0.9.1')
  await run('tdsrv version')
  check('nothing newer', (await run('tdsrv update')).text.includes('0.9.1 is the newest'))

  out = ['0.9.1', '0.9.2']
  if (marketsClosed(Date.now())) {
    say('Markets are closed: a new version arrives by itself, but not into the open reviews of the app')
    await withoutOrders(() => run('tdsrv service restart'))
    await until('it waits for a moment without an open review, or takes one', 100, () => updates.some((u) => u.state === 'waiting' || u.state === 'installing'))
    console.log(`      ${updates.findLast((u) => u.state === 'waiting')?.reason ?? 'it found a moment at once'}`)
    // The last review stays open for two minutes.
    await withoutOrders(() => until('version 0.9.2 runs', 240, async () => (await running()) === '0.9.2'))
  } else {
    say('Markets are open: `tdsrv update`')
    check('updated', (await run('tdsrv update')).text.includes('Updated from version 0.9.1 to 0.9.2'))
  }
  await same('0.9.2')
  await run('tdsrv version')

  for (const [version, reason] of [['0.9.3', 'crashes'], ['0.9.4', 'hangs']]) {
    say(`A new version that ${reason}, installed with \`tdsrv update\``)
    out.push(version)
    const r = await run('tdsrv update')
    check('it says that it went back', !r.ok && r.text.includes(`Version ${version} was not installed`) && r.text.includes('Version 0.9.2 runs again'))
    await same('0.9.2')
    await run('tdsrv version; tdsrv doctor --offline | grep updates')
  }

  say('The next good version, with the button in the app, while it sends orders')
  // It looks by itself a minute after its start. On a weekend that would come before the button.
  await withoutOrders(() => run('tdsrv service restart'))
  await until('the app is connected again', 60, () => app.call('server.updateStatus').then(() => true))
  out.push('0.9.5')
  updates.length = 0
  check('the app sees it', (await app.call('server.checkUpdate')).latest === '0.9.5')
  const pressed = await Promise.all([app.call('server.update'), app.call('server.update')])
  check('it is on its way', pressed.every((p) => p.requested))
  await until('version 0.9.5 runs', 120, async () => (await running()) === '0.9.5')
  await same('0.9.5')
  check('the app was told that the server goes down for it', updates.some((u) => u.state === 'installing' && u.latest === '0.9.5'))
  const last = (await app.call('server.updateStatus')).last
  check('and that it worked', last?.result === 'updated' && last.from === '0.9.2' && last.to === '0.9.5')
  await run('tdsrv version; tdsrv doctor --offline | grep updates; ls -la ~/.local/share/tdsrv/bin')
  await run('journalctl --user -u tdsrv --no-pager -o cat | grep -E "Update|did not show"')
  github.stop(true)
  console.log('\nAll of it worked.')
  process.exit(0)
}

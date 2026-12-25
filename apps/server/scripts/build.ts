// Single-file tdsrv binaries: `bun scripts/build.ts [target...]`
// Targets default to linux-x64, linux-arm64 and darwin-arm64. Output: dist/, with the
// licences of what is inside them in tdsrv-THIRD-PARTY-NOTICES.txt.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { section, thirdPartyNotices } from '../../../scripts/notices'
import { VERSION } from '../src/version'
import { requireBun } from './bunVersion'

try {
  requireBun()
} catch (e) {
  console.error((e as Error).message)
  process.exit(1)
}

const ALL = ['linux-x64', 'linux-arm64', 'darwin-arm64']
const targets = process.argv.slice(2).length ? process.argv.slice(2) : ALL
const root = join(import.meta.dir, '..')
const metafile = join(root, 'dist', 'meta.json')
mkdirSync(join(root, 'dist'), { recursive: true })

const bundled = new Set<string>()
for (const t of targets) {
  const out = join(root, 'dist', `tdsrv-${t}`)
  // The job worker is a second entrypoint so `new Worker(...)` finds it inside the binary.
  const args = ['build', '--compile', '--minify', `--target=bun-${t}`, `--metafile=${metafile}`, 'src/cli.ts', 'src/jobs/worker.ts', '--outfile', out]
  console.log(`building tdsrv ${VERSION} for ${t} with Bun ${Bun.version}`)
  // The Bun that passed the check above compiles, not whichever `bun` is first on the PATH.
  const r = spawnSync(process.execPath, args, { cwd: root, stdio: 'inherit' })
  if (r.status !== 0) process.exit(r.status ?? 1)
  const { outputs } = JSON.parse(readFileSync(metafile, 'utf8')) as { outputs: Record<string, { inputs: Record<string, { bytesInOutput: number }> }> }
  for (const o of Object.values(outputs)) for (const [file, { bytesInOutput }] of Object.entries(o.inputs)) if (bytesInOutput) bundled.add(resolve(root, file))
}
rmSync(metafile)

// Bun itself is in the binary too. Its download has no licence file, so take the one of this very version.
const bunLicence = `https://raw.githubusercontent.com/oven-sh/bun/bun-v${Bun.version}/LICENSE.md`
const res = await fetch(bunLicence, { signal: AbortSignal.timeout(30_000) })
if (!res.ok) throw new Error(`Third-party notices: ${bunLicence} answered ${res.status}`)
writeFileSync(join(root, 'dist', 'tdsrv-THIRD-PARTY-NOTICES.txt'), thirdPartyNotices('tdsrv', bundled) + section(`Bun ${Bun.version}`, await res.text()))

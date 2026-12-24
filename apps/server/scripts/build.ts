// Single-file tdsrv binaries: `bun scripts/build.ts [target...]`
// Targets default to linux-x64, linux-arm64 and darwin-arm64. Output: dist/.
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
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
mkdirSync(join(root, 'dist'), { recursive: true })

for (const t of targets) {
  const out = join(root, 'dist', `tdsrv-${t}`)
  // The job worker is a second entrypoint so `new Worker(...)` finds it inside the binary.
  const args = ['build', '--compile', '--minify', `--target=bun-${t}`, 'src/cli.ts', 'src/jobs/worker.ts', '--outfile', out]
  console.log(`building tdsrv ${VERSION} for ${t} with Bun ${Bun.version}`)
  // The Bun that passed the check above compiles, not whichever `bun` is first on the PATH.
  const r = spawnSync(process.execPath, args, { cwd: root, stdio: 'inherit' })
  if (r.status !== 0) process.exit(r.status ?? 1)
}

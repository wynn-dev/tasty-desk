// The oldest Bun that may build tdsrv. The binary carries Bun's own list of
// trusted certificate authorities, so an old Bun ships an old list.
// The version is written once, in .bun-version at the repository root, which
// CI also installs from.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

export const MIN_BUN = readFileSync(join(import.meta.dir, '..', '..', '..', '.bun-version'), 'utf8').trim()

export function requireBun(version: string = Bun.version): void {
  if (Bun.semver.order(version, MIN_BUN) >= 0) return
  throw new Error(
    `tdsrv must be built with Bun ${MIN_BUN} or newer (see .bun-version), but this is Bun ${version}. ` +
      'Older versions trust certificate authorities that have since been withdrawn. Install a newer Bun and build again.'
  )
}

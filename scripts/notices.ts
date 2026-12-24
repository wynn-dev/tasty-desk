// The licences of the libraries inside a build, as one text file. The Mac app
// (electron.vite.config.ts) and tdsrv (apps/server/scripts/build.ts) pass the files
// their bundler really put in, so there is no list of libraries to keep up to date.
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'

/** Bundled libraries that come without a licence text: `name@version` and why that is fine. Any other one fails the build. */
const WITHOUT_TEXT: Record<string, string> = {}

const isLicence = (file: string) => /^(licen[cs]e|copying|notice)/i.test(file)

/** The folder of an installed package, looked up from `from` the way Node does. */
export function packageDir(name: string, from: string): string {
  for (let dir = from; ; dir = dirname(dir)) {
    const found = join(dir, 'node_modules', name)
    if (existsSync(join(found, 'package.json'))) return realpathSync(found)
    if (dir === dirname(dir)) throw new Error(`Third-party notices: ${name} is not installed`)
  }
}

/** The library a bundled file belongs to; undefined for this repository's own code. */
function libraryOf(file: string): string | undefined {
  const inLibrary = /^.*[\\/]node_modules[\\/](?:@[^\\/]+[\\/])?[^\\/]+(?=[\\/])/.exec(file)
  if (inLibrary) return inLibrary[0]
  if (isAbsolute(file)) return undefined
  throw new Error(`Third-party notices: cannot tell which library ${JSON.stringify(file)} is from`)
}

export const section = (title: string, text: string) => `\n${'='.repeat(80)}\n${title}\n${'='.repeat(80)}\n\n${text.trim()}\n`

/** `files`: absolute paths of what was bundled. Throws when a library's licence is missing. */
export function thirdPartyNotices(product: string, files: Iterable<string>, withoutText = WITHOUT_TEXT): string {
  const texts = new Map<string, string>()
  const missing: string[] = []
  for (const dir of new Set(Array.from(files, libraryOf))) {
    if (!dir) continue
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
    const id = `${pkg.name}@${pkg.version}`
    const text = readdirSync(dir)
      .filter(isLicence)
      .sort()
      .map((f) => readFileSync(join(dir, f), 'utf8').trim())
      .filter(Boolean)
      .join('\n\n')
    if (text) texts.set(id, text)
    else if (withoutText[id]) texts.set(id, `Licence: ${pkg.license ?? 'not stated'}. No licence text is included: ${withoutText[id]}`)
    else missing.push(id)
  }
  if (missing.length) throw new Error(`Third-party notices: no licence text in ${missing.join(', ')}. Add the reason to WITHOUT_TEXT in scripts/notices.ts if that is fine.`)
  const parts = [...texts].sort(([a], [b]) => (a < b ? -1 : 1)).map(([id, text]) => section(id, text))
  return `${product} includes the third-party software listed here, under these licences.\n${parts.join('')}`
}

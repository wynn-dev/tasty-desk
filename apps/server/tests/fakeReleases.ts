import { createHash, generateKeyPairSync, type KeyObject } from 'node:crypto'
import { publicHalf, signSums } from '../scripts/sign-release'

/** A release as GitHub lists it, plus what is wrong with it. */
export interface FakeRelease {
  version: string
  tag?: string
  draft?: boolean
  prerelease?: boolean
  /** what the program is; by default a script that says its version */
  program?: string | Uint8Array
  /** what is served in place of the program that was signed */
  served?: string | Uint8Array
  /** the assets, by name, last word on everything */
  assets?: (a: Record<string, string | Uint8Array>) => void
  /** signed as another version, or with another key */
  signedAs?: string
  signedWith?: KeyObject
}

export const ASSET = 'tdsrv-linux-x64'
export const says = (version: string) => `#!/bin/sh\necho ${version}\n`

/** A GitHub on this computer, with a release key made for the test. */
export function fakeReleases() {
  const { privateKey } = generateKeyPairSync('ed25519')
  const gh = {
    key: publicHalf(privateKey),
    releases: [] as FakeRelease[],
    asked: [] as string[],
    /** answers instead, when it returns something */
    answer: (_path: string): Response | undefined => undefined,
    clock: () => Date.now(),
    api: '',
    assets(r: FakeRelease) {
      const program = r.program ?? says(r.version)
      const list = `${createHash('sha256').update(program).digest('hex')}  ${ASSET}\n${'0'.repeat(64)}  tdsrv-linux-arm64\n`
      const { sums, signature } = signSums(list, r.signedAs ?? r.version, r.signedWith ?? privateKey)
      const a: Record<string, string | Uint8Array> = { [ASSET]: r.served ?? program, SHA256SUMS: sums, 'SHA256SUMS.sig': signature }
      r.assets?.(a)
      return a
    },
    stop: () => server.stop(true)
  }
  const server: Bun.Server<undefined> = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(req): Response {
      const path = new URL(req.url).pathname
      gh.asked.push(path)
      const headers = { date: new Date(gh.clock()).toUTCString() }
      const instead = gh.answer(path)
      if (instead) return instead
      if (path === '/releases')
        return Response.json(
          gh.releases.map((r) => ({
            tag_name: r.tag ?? `v${r.version}`,
            draft: r.draft ?? false,
            prerelease: r.prerelease ?? false,
            assets: Object.entries(gh.assets(r)).map(([name, data]) => ({ name, size: Buffer.byteLength(data), browser_download_url: `${server.url}${r.tag ?? `v${r.version}`}/${name}` }))
          })),
          { headers }
        )
      const [, tag, name] = path.split('/')
      const r = gh.releases.find((x) => (x.tag ?? `v${x.version}`) === tag)
      const data = r && gh.assets(r)[name]
      return data === undefined ? new Response('no', { status: 404 }) : new Response(data as BodyInit, { headers })
    }
  })
  gh.api = `${server.url}releases`
  return gh
}

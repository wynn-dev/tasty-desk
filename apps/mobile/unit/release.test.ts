import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import config from '../one.config'

// the bundler that comes with vitest; the app itself does not depend on it
const from = (file: string, pkg: string) => createRequire(file).resolve(pkg)
const { build } = createRequire(import.meta.url)(from(from(from(import.meta.url, 'vitest/package.json'), 'vite/package.json'), 'rolldown')) as {
  build(options: object): Promise<{ output: { code?: string }[] }>
}

/** The whole app, bundled as with or without TD_TEST_HOOKS=1. */
async function bundle(testHooks: boolean) {
  const { output } = await build({
    input: fileURLToPath(new URL('../app/App.tsx', import.meta.url)),
    external: [/^one(\/|$)/, /^react(\/|$)/],
    moduleTypes: { '.css': 'empty', '.png': 'dataurl' },
    tsconfig: false, // one that One generates
    transform: { define: { __TD_TEST_HOOKS__: String(testHooks) } },
    write: false,
    output: { minify: true, codeSplitting: false }
  })
  return output.map((o) => o.code ?? '').join('\n')
}

// scripts/release-ios.sh refuses a build that contains one of these; this says so before the merge
const markers = ['fixture-cmd', 'Test iPhone', 'td.test.biometry']
const found = (code: string) => markers.filter((m) => code.includes(m))

it('a test build has the test hooks, and a release build none of them', async () => {
  expect(found(await bundle(true))).toEqual(markers)
  const release = await bundle(false)
  expect(release).toContain('td.pairing')
  expect(found(release)).toEqual([])
}, 30_000)

it('plain HTTP is allowed on the local network and Tailscale addresses, and nowhere else', () => {
  // iOS blocks http://100.x.y.z under NSAllowsLocalNetworking alone
  expect(config.native.app.ios.appTransportSecurity).toEqual({
    NSAllowsLocalNetworking: true,
    NSExceptionDomains: { '100.64.0.0/10': { NSExceptionAllowsInsecureHTTPLoads: true } }
  })
})

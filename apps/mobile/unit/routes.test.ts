// Whatever link is opened from outside, the app is on screen, once, and is the
// same one as before: a release's router takes no link at all, and only a test
// build has routes that stand in place of the app.
import { readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { createElement, type ComponentType } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const { renderToStaticMarkup } = createRequire(new URL('../../desktop/package.json', import.meta.url))('react-dom/server')

const world = vi.hoisted(() => ({ hooks: false, path: '/', ran: false, tab: 'chart' }))
vi.mock('one', () => ({ Slot: () => '[route]', usePathname: () => world.path, useSearchParams: () => new URLSearchParams(), Redirect: ({ href }: { href: string }) => `[to ${href}]` }))
vi.mock('../lib/hooks', () => ({
  get TEST_HOOKS() {
    return world.hooks
  }
}))
vi.mock('../lib/store', async (real) => ({ ...(await real()), useStore: (store: { get(): unknown }) => store.get() }))
vi.mock('../lib/testing', () => ({ fixtureRan: { get: () => world.ran, set: () => {} } }))
vi.mock('../app/boot', () => ({}))
vi.mock('../app/App', () => ({ App: ({ children }: { children: unknown }) => ['[app]', children] }))
vi.mock('../lib/state', () => ({ ui: { get: () => ({ tab: world.tab }) } }))
vi.mock('../app/Bench', () => ({ Bench: () => '[bench]' }))
vi.mock('../lib/fixtures', () => ({ applyFixture: async () => {} }))

const files = readdirSync(new URL('../routes', import.meta.url)).filter((f) => f.endsWith('.tsx'))
const drawn = async (file: string) => renderToStaticMarkup(createElement(((await import(`../routes/${file}`)) as { default: ComponentType }).default))
/** What is on screen at `path`: the layout, around the route. */
async function at(path: string, hooks: boolean, ran = false): Promise<string> {
  Object.assign(world, { path, hooks, ran })
  return drawn('_layout.tsx')
}
/** one.config.ts as a build with or without the test hooks reads it. */
async function config(hooks: boolean) {
  vi.stubEnv('TD_TEST_HOOKS', hooks ? '1' : '0')
  return (await import('../one.config')).default as unknown as { app: { scheme?: string }; router: { linking: { prefixes: string[] } }; native: { app: { ios: { infoPlist: Record<string, unknown> } } } }
}
beforeEach(() => {
  vi.resetModules()
  world.tab = 'chart'
})
afterEach(() => vi.unstubAllEnvs())

it('a release takes no link from outside: its router matches none, and tastydesk:// is only for the pairing', async () => {
  const release = await config(false)
  expect(release.app.scheme).toBeUndefined()
  // an empty list would match every link
  expect(release.router.linking.prefixes).toHaveLength(1)
  for (const link of ['tastydesk://chart', 'tastydesk:///portfolio', 'tastydesk://pair?u=x', 'https://tastydesk.app/chart', '/lists']) expect(release.router.linking.prefixes.some((p) => link.startsWith(p)), link).toBe(false)
  expect(release.native.app.ios.infoPlist.CFBundleURLTypes).toEqual([{ CFBundleURLSchemes: ['tastydesk'] }])
  vi.resetModules()
  const test = await config(true)
  expect(test.app.scheme).toBe('tastydesk')
  expect(test.router.linking.prefixes).toEqual([])
})

it('a release has the app at every path, opens on the tab it was left on, and has no page for tests', async () => {
  for (const path of ['/', '/chart', '/pair', '/bench', '/fixture', '/nosuchroute', '/__one_profiler/start']) expect(await at(path, false)).toBe('[app][route]')
  for (const tab of ['chart', 'portfolio']) {
    world.tab = tab
    expect(await drawn('index.tsx')).toBe(`[to /${tab}]`)
  }
  for (const file of files.filter((f) => f !== '_layout.tsx' && f !== 'index.tsx')) expect(await drawn(file), file).toBe('')
})

it('no path is without a route: the router shows nothing at all for one it cannot match', () => {
  expect(files).toContain('[...link].tsx')
  expect(files).toContain('_layout.tsx')
})

it('a test build has its two routes in place of the app, /fixture until it has run, and every other link stays on the tab', async () => {
  for (const path of ['/fixture', '/bench']) expect(await at(path, true)).toBe('[route]')
  expect(await at('/fixture', true, true)).toBe('[app][route]')
  for (const path of ['/', '/pair', '/nosuchroute']) expect(await at(path, true)).toBe('[app][route]')
  expect(await drawn('bench.tsx')).toBe('[bench]')
  expect(await drawn('fixture.tsx')).toContain('fixture running')
  world.tab = 'lists'
  expect(await drawn('[...link].tsx')).toBe('[to /lists]')
})

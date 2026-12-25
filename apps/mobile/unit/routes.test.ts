// Whatever tastydesk:// link is opened, the app is on screen, once, and is the
// same one as before: it is drawn by the layout, which no link replaces.
import { readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { createElement, type ComponentType } from 'react'
import { beforeEach, expect, it, vi } from 'vitest'

const { renderToStaticMarkup } = createRequire(new URL('../../desktop/package.json', import.meta.url))('react-dom/server')

const world = vi.hoisted(() => ({ hooks: false, path: '/', ran: false }))
vi.mock('one', () => ({ Slot: () => '[route]', usePathname: () => world.path, useSearchParams: () => new URLSearchParams() }))
vi.mock('../lib/hooks', () => ({
  get TEST_HOOKS() {
    return world.hooks
  }
}))
vi.mock('../lib/store', async (real) => ({ ...(await real()), useStore: (store: { get(): unknown }) => store.get() }))
vi.mock('../lib/testing', () => ({ fixtureRan: { get: () => world.ran, set: () => {} } }))
vi.mock('../app/boot', () => ({}))
vi.mock('../app/App', () => ({ App: () => '[app]' }))
vi.mock('../app/Bench', () => ({ Bench: () => '[bench]' }))
vi.mock('../lib/fixtures', () => ({ applyFixture: async () => {} }))

const files = readdirSync(new URL('../routes', import.meta.url)).filter((f) => f.endsWith('.tsx'))
const drawn = async (file: string) => renderToStaticMarkup(createElement(((await import(`../routes/${file}`)) as { default: ComponentType }).default))
/** What is on screen at `path`: the layout, around the route. */
async function at(path: string, hooks: boolean, ran = false): Promise<string> {
  Object.assign(world, { path, hooks, ran })
  return drawn('_layout.tsx')
}
beforeEach(() => vi.resetModules())

it('a release build shows the app at every link, and no route draws anything of its own', async () => {
  for (const path of ['/', '/pair', '/bench', '/fixture', '/nosuchroute', '/hello', '/__one_profiler/start']) expect(await at(path, false)).toBe('[app][route]')
  for (const file of files.filter((f) => f !== '_layout.tsx')) expect(await drawn(file)).toBe('')
})

it('no link is without a route: the router shows nothing at all for one it cannot match', () => {
  expect(files).toContain('[...link].tsx')
  expect(files).toContain('_layout.tsx')
})

it('a test build has its two routes in place of the app, /fixture until it has run, and the app at every other link', async () => {
  for (const path of ['/fixture', '/bench']) expect(await at(path, true)).toBe('[route]')
  expect(await at('/fixture', true, true)).toBe('[app][route]')
  for (const path of ['/', '/pair', '/nosuchroute']) expect(await at(path, true)).toBe('[app][route]')
  expect(await drawn('bench.tsx')).toBe('[bench]')
  expect(await drawn('fixture.tsx')).toContain('fixture running')
})

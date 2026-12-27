import { createElement } from 'react'
import { createRequire } from 'node:module'
import { expect, it, vi } from 'vitest'
import { Settings } from '../app/Settings'

const { renderToStaticMarkup } = createRequire(new URL('../../desktop/package.json', import.meta.url))('react-dom/server')
const world = vi.hoisted(() => ({ conn: {} as object }))
vi.mock('../lib/conn', () => ({ APP_VERSION: '1', conn: { get: () => world.conn } }))
vi.mock('../lib/store', () => ({ useStore: (s: { get(): unknown }) => s.get() }))
vi.mock('../lib/device', () => ({ biometry: () => ({ name: 'Face ID', state: 'ready' }) }))
vi.mock('../lib/haptics', () => ({}))
vi.mock('../lib/lock', () => ({}))
vi.mock('../lib/perf', () => ({ budgets: () => ({}), perf: { get: () => ({ resumes: [] }) } }))
vi.mock('../lib/quotes', () => ({ stats: {} }))
vi.mock('../lib/state', () => ({ settings: { get: () => ({}) } }))
vi.mock('../lib/textScale', () => ({ pt: (n: number) => n }))
vi.mock('../app/SettingMenu', () => ({ SettingMenu: () => null }))
vi.mock('../lib/connWords', () => ({ lastReady: { get: () => undefined }, connWords: () => ({ trouble: 'Offline' }) }))
vi.mock('../app/ActButton', () => ({ ActButton: () => null }))
vi.mock('../app/bits', () => ({ EnvTag: () => null, Seg: () => null }))
vi.mock('../app/SheetBody', () => ({}))

const status = { api: 'connected', marketData: 'connected', account: 'connected', env: 'simulator' }
const screen = (state: string) => {
  world.conn = { state, status, features: [], device: { permissions: [] }, pairing: {}, tradeKey: 'ready' }
  return renderToStaticMarkup(createElement(Settings))
}

it.each(['idle', 'connecting', 'failed'])('while %s, the last known tastytrade status is not shown as current', (state) => {
  expect(screen(state)).not.toMatch(/API connected|quotes connected|account connected/)
  expect(screen(state)).toContain('Unknown while the server is not connected')
})

it('while connected it is', () => {
  expect(screen('ready')).toContain('<span class="up">API connected</span><span class="up">quotes connected</span><span class="up">account connected</span>')
})

import { createElement } from 'react'
import { createRequire } from 'node:module'
import { expect, it, vi } from 'vitest'
import { Diagnostics } from '../app/Diagnostics'
import { Settings } from '../app/Settings'

const { renderToStaticMarkup } = createRequire(new URL('../../desktop/package.json', import.meta.url))('react-dom/server')
const world = vi.hoisted(() => ({ conn: {} as object, copy: vi.fn(), press: () => {} }))
vi.mock('one', () => ({ One: { Clipboard: { setString: world.copy } } }))
vi.mock('one/ios', () => ({ iOS: {
  Form: ({ children }: any) => children,
  Section: ({ children, title, footer }: any) => [title, children, footer],
  Text: ({ text }: any) => text,
  LabeledContent: ({ label, value }: any) => label + ' ' + value,
  Button: ({ label, children, onPress }: any) => {
    if (label === 'Copy diagnostics') world.press = onPress
    return label ?? children
  },
  HStack: ({ children }: any) => children, Slot: 'div', Spacer: 'i', Image: () => null, Picker: () => null
} }))
vi.mock('../app/Page', () => ({ usePaneInsets: () => ({ top: 0, bottom: 0 }) }))
vi.mock('../app/theme', () => ({ useDark: () => true }))
vi.mock('../lib/conn', () => ({ APP_VERSION: '1', conn: { get: () => world.conn } }))
vi.mock('../lib/store', () => ({ useStore: (s: { get(): unknown }) => s.get() }))
vi.mock('../lib/nav', () => ({ asking: { set() {} } }))
vi.mock('../app/visible', async () => ({ ScreenShown: (await import('react')).createContext(true) }))
vi.mock('../lib/device', () => ({ biometry: () => ({ name: 'Face ID', state: 'ready' }) }))
vi.mock('../lib/haptics', () => ({}))
vi.mock('../lib/lock', () => ({}))
vi.mock('../lib/perf', () => ({ budgets: () => ({}), perf: { get: () => ({ resumes: [] }) } }))
vi.mock('../lib/quotes', () => ({ stats: { updates: 35, flushes: 22, batches: 4 } }))
vi.mock('../lib/state', () => ({ settings: { get: () => ({}) } }))
vi.mock('../lib/textScale', () => ({ pt: (n: number) => n, useTextScale: () => 1 }))
vi.mock('../lib/connWords', () => ({ lastReady: { get: () => undefined }, connWords: () => ({ trouble: 'Offline' }) }))
vi.mock('../app/ActButton', () => ({ ActButton: () => null }))

const status = { api: 'connected', marketData: 'connected', account: 'connected', env: 'mock', hasCredentials: true }
const screen = (state: string, changes = {}, permissions = ['read', 'preview', 'trade', 'modify']) => {
  world.conn = { state, status: { ...status, ...changes }, device: { permissions }, pairing: {}, tradeKey: 'ready' }
  return renderToStaticMarkup(createElement(Settings))
}

it.each(['idle', 'connecting', 'failed'])('while %s, the last known tastytrade status is not shown as current', (state) => {
  expect(screen(state)).not.toContain('Connected')
  expect(screen(state)).toContain('Status Offline')
})

it('does not present a cached server lock as current', () => {
  const page = screen('idle', { readOnly: true, readOnlyLocked: true })
  expect(page).toContain('Read only Unknown')
  expect(page).not.toContain('Locked on the server')
})

it('distinguishes changing a price from cancelling, and both from placing orders', () => {
  const cancel = screen('ready', {}, ['read', 'modify'])
  expect(cancel).toContain('This device cannot place new orders. You can cancel orders.')
  expect(cancel).toContain('Can approve agent changes and cancellations.')
  expect(screen('ready', {}, ['read', 'preview', 'modify'])).toContain('You can change or cancel orders.')
  const locked = screen('ready', { readOnly: true }, ['read', 'modify'])
  expect(locked).not.toMatch(/Review still works|Can cancel orders/)
})

it('summarises healthy connections once and names only parts in trouble', () => {
  expect(screen('ready').match(/Connected/g)).toHaveLength(1)
  const trouble = screen('ready', { marketData: 'connecting', account: 'error' })
  expect(trouble).toContain('Quotes Connecting')
  expect(trouble).toContain('Account Error')
  expect(trouble).not.toContain('Connected')
  expect(screen('ready', { api: 'disconnected' })).toContain('tastytrade API Disconnected')
})

it('keeps device ID and performance details in Diagnostics and copies only the displayed facts', () => {
  const page = screen('ready')
  expect(page).toContain('Diagnostics')
  expect(page).not.toMatch(/Cold start|Device ID|Batches/)
  world.conn = { device: { id: 'test-device' }, pairing: { url: 'private-address' } }
  world.copy.mockResolvedValue(true)
  const diagnostics = renderToStaticMarkup(createElement(Diagnostics))
  expect(diagnostics).toContain('Device ID test-device')
  world.press()
  const text = world.copy.mock.calls[0][0]
  expect(text).toContain('Device ID: test-device')
  expect(text).toContain('Batches: 4')
  expect(text).not.toContain('private-address')
})

import { createRequire } from 'node:module'
import { createElement } from 'react'
import { beforeEach, expect, it, vi } from 'vitest'
import { Pairing, TradeKeySetup } from '../app/Pairing'
import { opened } from '../lib/openedLink'

const { act, create } = createRequire(new URL('../../desktop/package.json', import.meta.url))('react-test-renderer')
const source = vi.hoisted(() => ({ link: '', pair: vi.fn(), device: { permissions: [] as string[] } }))
vi.mock('one', () => ({ One: { Keyboard: { dismiss() {} } } }))
vi.mock('one/ios', () => ({ iOS: { PasteButton: 'paste', Image: 'image' } }))
vi.mock('../app/theme', () => ({ useDark: () => true }))
vi.mock('one/ui', () => ({ Spinner: 'span' }))
vi.mock('../app/scanQr', () => ({ canScan: () => true, scanQr: async () => source.link }))
vi.mock('../app/reserve', () => ({ usePage: () => ({ pad: {}, room: {} }) }))
vi.mock('../lib/keyboard', () => ({ useKeyboardHeight: () => 0 }))
vi.mock('../lib/haptics', () => ({ haptic: { success() {}, error() {} } }))
vi.mock('../lib/conn', () => ({ pair: source.pair, conn: { get: () => source, subscribe: () => () => {} } }))
vi.mock('../lib/device', () => ({ biometry: () => ({ name: 'Touch ID', available: true }) }))

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, IS_REACT_NATIVE_TEST_ENVIRONMENT: true, requestAnimationFrame: () => 0 })
  source.link = ''
  opened.set(null)
  source.pair.mockReset()
})

it.each(['pair-scan', 'pair-paste'])('%s shows the destination before Pair and never acts on a discarded link', async (id) => {
  const view = await act(async () => create(createElement(Pairing)))
  const get = (name: string) => view.root.findByProps({ 'data-testid': name })
  const tap = (name: string) => act(async () => {
    if (name === 'pair-paste') view.root.findByProps({ testID: name }).props.onPaste([source.link])
    else await get(name).props.onClick()
  })
  source.link = 'invalid'
  await tap(id)
  expect(get('pair-error').children.join('')).toMatch(/pairing link/)
  await tap('pair-offer-forget')
  source.link = 'tastydesk://pair?url=https%3A%2F%2Fexample.com&code=7KQ2M-9XD4P'
  await tap(id)
  expect(get('pair-offer-address').children.join('')).toBe('https://example.com')
  expect(source.pair).not.toHaveBeenCalled()
  await tap('pair-offer-forget')
  source.link = source.link.replace('example.com', 'desk.example.org')
  await tap(id)
  expect(get('pair-offer-address').children.join('')).toBe('https://desk.example.org')
  expect(source.pair).not.toHaveBeenCalled()
  await tap('pair-submit')
  expect(source.pair).toHaveBeenCalledExactlyOnceWith({ link: source.link, name: 'iPhone' })
  await act(async () => view.unmount())
})

it('explains an empty paste without discarding the other choices', async () => {
  const view = await act(async () => create(createElement(Pairing)))
  await act(async () => view.root.findByProps({ testID: 'pair-paste' }).props.onPaste([]))
  expect(view.root.findByProps({ 'data-testid': 'pair-error' }).children.join('')).toMatch(/No link/)
  expect(view.root.findByProps({ 'data-testid': 'pair-manual' })).toBeDefined()
  expect(source.pair).not.toHaveBeenCalled()
  await act(async () => view.unmount())
})

it.each([
  { permissions: ['read', 'preview'], canTrade: false },
  { permissions: ['read', 'modify'], canTrade: false },
  { permissions: ['read', 'preview', 'trade'], canTrade: true }
])('after pairing with $permissions, offers trading only with trade permission', async ({ permissions, canTrade }) => {
  source.device.permissions = permissions
  const onSkip = vi.fn()
  const view = await act(async () => create(createElement(TradeKeySetup, { onSkip })))
  const buttons = view.root.findAllByType('button')
  const labels = buttons.map((button: { children: string[] }) => button.children.join(''))
  if (canTrade) {
    expect(labels).toEqual(['Turn on trading with Touch ID', 'Later'])
    expect(JSON.stringify(view.toJSON())).not.toContain('pair again')
  } else {
    expect(labels).toEqual(['Continue'])
    expect(JSON.stringify(view.toJSON())).toContain(permissions.includes('modify') ? 'Can cancel orders.' : 'To place orders, pair with a code that includes preview and trade.')
    await act(async () => buttons[0].props.onClick())
    expect(onSkip).toHaveBeenCalledOnce()
  }
  await act(async () => view.unmount())
})

import { createRequire } from 'node:module'
import { createElement } from 'react'
import { beforeEach, expect, it, vi } from 'vitest'
import { Pairing } from '../app/Pairing'
import { opened } from '../lib/openedLink'

const { act, create } = createRequire(new URL('../../desktop/package.json', import.meta.url))('react-test-renderer')
const source = vi.hoisted(() => ({ link: '', pair: vi.fn() }))
vi.mock('one', () => ({ One: { Clipboard: { getString: async () => source.link }, Keyboard: { dismiss() {} } } }))
vi.mock('one/ui', () => ({ Spinner: 'span' }))
vi.mock('../app/scanQr', () => ({ canScan: () => true, scanQr: async () => source.link }))
vi.mock('../app/reserve', () => ({ usePage: () => ({ pad: {}, room: {} }) }))
vi.mock('../lib/keyboard', () => ({ useKeyboardHeight: () => 0 }))
vi.mock('../lib/haptics', () => ({ haptic: { success() {}, error() {} } }))
vi.mock('../lib/conn', () => ({ pair: source.pair }))
vi.mock('../lib/device', () => ({}))

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, IS_REACT_NATIVE_TEST_ENVIRONMENT: true, requestAnimationFrame: () => 0 })
  opened.set(null)
  source.pair.mockReset()
})

it.each(['pair-scan', 'pair-paste'])('%s shows the destination before Pair and never acts on a discarded link', async (id) => {
  const view = await act(async () => create(createElement(Pairing)))
  const get = (name: string) => view.root.findByProps({ 'data-testid': name })
  const tap = (name: string) => act(async () => get(name).props.onClick())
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

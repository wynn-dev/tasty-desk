import type { OrderIntent } from '@tasty-desk/core/types'
import { createElement } from 'react'
import { createRequire } from 'node:module'
import { expect, it, vi } from 'vitest'
import { IntentNotice } from '../app/IntentNotice'
import { elements } from './hooks'
import { intentOf } from './intents'

const { renderToStaticMarkup } = createRequire(new URL('../../desktop/package.json', import.meta.url))('react-dom/server')
const world = vi.hoisted(() => ({ device: {} as object, sent: [] as string[] }))
vi.mock('react', async (real) => ({ ...(await real<object>()), ...(await import('./hooks')).hooks }))
vi.mock('../lib/conn', () => ({ conn: { get: () => ({ pairing: {}, state: 'ready', tradeKey: 'ready', device: world.device }) } }))
vi.mock('../lib/store', async (real) => ({ ...(await real<object>()), useStore: (s: { get(): unknown }) => s.get() }))
vi.mock('../lib/persist', () => ({ readJson: () => undefined, writeJson: () => {}, stored: (k: string) => k }))
vi.mock('../lib/orders', () => ({ acknowledge: async () => void world.sent.push('dismiss'), hide: async () => void world.sent.push('hide') }))
vi.mock('../lib/orderSheet', () => ({}))
vi.mock('../lib/textScale', () => ({ pt: (n: number) => n }))
vi.mock('../app/IntentView', () => ({ IntentOutcome: () => null, Summary: () => null }))

const trader = { id: 'dev_1', permissions: ['read', 'preview', 'trade'], tradeKey: true }
const notice = (device: object, x: Partial<OrderIntent> = {}) => {
  world.device = device
  return renderToStaticMarkup(createElement(IntentNotice, { intent: intentOf({ outcome: 'unknown', stillCounts: true, ...x }), testID: 'n' }))
}

it('says what hiding an order does when that lets another close go out, else that it is hidden here', () => {
  const lifts = notice(trader)
  expect(lifts).toContain('it no longer holds back another order that closes the same position')
  // in the size and colour of the order's own lines, not the faint small print
  expect(lifts).toContain('<span style="font-size:12px">Check it at tastytrade first.')
  expect(lifts).toContain('>I checked, dismiss<')
  expect(lifts).not.toContain('Hide on this iPhone')
  for (const only of [
    notice(trader, { stillCounts: undefined }),
    notice(trader, { gone: true }),
    notice({ ...trader, permissions: ['read', 'preview', 'modify'] }),
    notice({ ...trader, tradeKey: false })
  ]) {
    expect(only).toContain('>Hide on this iPhone<')
    expect(only).not.toMatch(/I checked|no longer holds back/)
  }
})

it('the button that says it hides only hides, and only the one below the warning dismisses', () => {
  const button = (device: object) => {
    world.device = device
    return elements(IntentNotice({ intent: intentOf({ outcome: 'unknown', stillCounts: true }), testID: 'n' })).find((e) => e.props['data-testid'] === 'n-hide')!
  }
  const [hides, dismisses] = [button({ ...trader, permissions: ['read', 'preview'] }), button(trader)]
  expect([hides.props.children, dismisses.props.children]).toEqual(['Hide on this iPhone', 'I checked, dismiss'])
  // two buttons: a finger that went down on the one is not let go on the other
  expect(hides.key).not.toBe(dismisses.key)
  hides.props.onClick()
  dismisses.props.onClick()
  expect(world.sent).toEqual(['hide', 'dismiss'])
})

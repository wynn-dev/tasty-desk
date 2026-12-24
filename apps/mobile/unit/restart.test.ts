// The app opens again after it was killed mid-send: the strip over every screen,
// from nothing but what is saved of the send.
import { createRequire } from 'node:module'
import { createElement } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { Answers, useTold } from '../app/Answers'
import { conn } from '../lib/conn'
import { putIntents } from '../lib/intents'
import { noRecord } from '../lib/orders'
import { intentOf } from './intents'

const { act, create } = createRequire(new URL('../../desktop/package.json', import.meta.url))('react-test-renderer')
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, IS_REACT_NATIVE_TEST_ENVIRONMENT: true })

const SENT = vi.hoisted(() => [{ id: 'i1', serverId: 'home', env: 'mock', deviceId: 'dev_1', sentAt: 1_800_000_000_000 }])
vi.mock('one', () => ({ One: { AppState: { current: () => 'active' } } }))
vi.mock('../lib/persist', () => ({ readJson: (k: string) => (k === 'td.sent' ? SENT : undefined), writeJson() {}, stored: (k: string) => k }))
vi.mock('../lib/device', () => ({ biometry: () => ({ name: 'Face ID' }) }))
vi.mock('../lib/haptics', () => ({ haptic: {} }))
vi.mock('../lib/lock', async () => ({ lock: (await import('../lib/store')).createStore({ locked: false }) }))
vi.mock('../lib/quotes', () => ({ getQuote: () => undefined, isFresh: () => false }))
vi.mock('../lib/conn', async () => ({
  // as saved: this phone is paired and not connected yet
  conn: (await import('../lib/store')).createStore({ pairing: { serverId: 'home' }, state: 'connecting', device: { id: 'dev_1', permissions: [] }, status: { env: 'mock' }, features: [] }),
  getClient: () => null,
  onServer() {}
}))

let screen: any
const Screen = () => createElement('main', { told: useTold() }, createElement(Answers))
const text = (n: any): string => (typeof n === 'string' ? n : n.children.map(text).join(''))
const all = (id: string) => screen.root.findAll((x: any) => typeof x.type === 'string' && x.props['data-testid'] === id)
/** What each strip says; the count the screens make room for is the same. */
function strips(): string[] {
  const list = all('answer').map(text)
  expect(screen.root.findByType('main').props.told).toBe(list.length)
  return list
}
afterEach(() => act(async () => screen.unmount()))

it('is there from the start, says only what is known, names the order once the server has, and goes when it is closed', async () => {
  await act(async () => void (screen = create(createElement(Screen))))
  expect(strips()).toEqual([expect.stringMatching(/^Order action · sent .* · SIM ?Outcome unknown until the server answers\. It is never resent\.✕$/)])
  await act(async () => noRecord.set(['i1']))
  expect(strips()).toEqual([expect.stringMatching(/The server has no record of it: check your orders and positions/)])
  await act(async () => {
    noRecord.set([])
    putIntents(intentOf({ outcome: 'unknown' }))
  })
  expect(strips()).toEqual(['BUY 1 AAPL · SIM · account …0001Outcome unknown. The server is checking; it is never resent.✕'])
  await act(async () => putIntents(intentOf({ outcome: 'rejected', error: 'No buying power', updatedAt: 2000 })))
  expect(strips()).toEqual(['BUY 1 AAPL · SIM · account …0001Rejected: No buying power✕'])
  await act(async () => all('answer-close')[0].props.onClick())
  expect(strips()).toEqual([])
})

it('shows nothing on a phone that was unpaired', async () => {
  await act(async () => conn.set((c) => ({ ...c, pairing: null, status: null })))
  await act(async () => void (screen = create(createElement(Screen))))
  expect(strips()).toEqual([])
})

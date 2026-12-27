// The button that signs and sends says all of what is signed, in the same words
// and order, whatever else is drawn on it.
import { createRequire } from 'node:module'
import { createElement } from 'react'
import { expect, it, vi } from 'vitest'
import type { OrderIntent } from '@tasty-desk/core/types'
import { SendButton } from '../app/IntentView'
import { signedWords } from '../lib/orderFlow'
import { cancelHeadline, changeHeadline, describeIntent, describeSummary } from '../lib/ticket'
import { intentOf } from './intents'

const { act, create } = createRequire(new URL('../../desktop/package.json', import.meta.url))('react-test-renderer')
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, IS_REACT_NATIVE_TEST_ENVIRONMENT: true })

vi.mock('one', () => ({ One: { AppState: { current: () => 'active', subscribe: () => () => {} }, Keyboard: { dismiss() {} } }, useSystemScheme: () => 'dark', getSystemScheme: () => 'dark', onUserSchemeChange: () => () => {} }))
vi.mock('one/ui', () => ({ Spinner: 'i' }))
vi.mock('one/ios', () => ({ iOS: { Image: 'i' } }))
vi.mock('one/values', () => ({ Values: { create: () => ({ get: () => 0, set() {} }) }, useValue: () => ({}) }))
vi.mock('../lib/persist', () => ({ readJson: () => undefined, writeJson() {}, stored: (k: string) => k }))
vi.mock('../lib/haptics', () => ({ haptic: { tap() {} } }))
vi.mock('../lib/device', () => ({ biometry: () => ({ name: 'Face ID', state: 'ready' }) }))
vi.mock('../lib/conn', async () => ({ conn: (await import('../lib/store')).createStore({}), onServer() {} }))

interface Node {
  children?: (Node | string)[] | null
}
const words = (n: Node | string | null): string => (n === null ? '' : typeof n === 'string' ? n : (n.children ?? []).map(words).join(''))
async function drawn(phase: object, canSend = true, text?: string) {
  let screen!: { toJSON(): Node; unmount(): void }
  await act(async () => void (screen = create(createElement(SendButton, { phase, canSend, text, onSend() {}, testID: 'send' } as never))))
  const said = words(screen.toJSON())
  await act(async () => screen.unmount())
  return said
}
/** The words that are signed, with the marks between them drawn as commas. */
const signed = (i: OrderIntent, label: string) => signedWords({ intent: i, label }).replaceAll(' · ', ', ')

const place = intentOf({ operation: 'place' })
const change = intentOf({ operation: 'replace', targetOrderId: '31' })
const cancel = intentOf({ operation: 'cancel', summary: ['Cancel order 31', '#31 BUY 1 AAPL · LMT 1.00 · DAY'], request: undefined })

it('says what it does, and every word that is signed, whole', async () => {
  const label = describeIntent(place)
  expect(await drawn({ kind: 'reviewed', intent: place, label })).toBe(`Send with Face ID${signed(place, label)}`)
})
it('goes on saying it while it is sent, and where trading is off', async () => {
  const label = describeIntent(place)
  expect(await drawn({ kind: 'sending', intent: place, label })).toBe(`Sending${signed(place, label)}`)
  expect(await drawn({ kind: 'reviewed', intent: place, label }, false)).toBe(`Trading is off${signed(place, label)}`)
})
it('a change and a cancel say their own headline, under the review that lists the rest', async () => {
  expect(await drawn({ kind: 'reviewed', intent: change, label: describeSummary(change) }, true, changeHeadline(change))).toBe(`Change with Face ID${signed(change, changeHeadline(change))}`)
  expect(await drawn({ kind: 'reviewed', intent: cancel, label: describeSummary(cancel) }, true, cancelHeadline(cancel))).toBe(`Confirm with Face ID${signed(cancel, cancelHeadline(cancel))}`)
})

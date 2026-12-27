// What the app takes the on-screen keyboard's height to be, and with it how far a
// sheet stands up, whatever iOS tells of it and in whatever order.
import { createElement } from 'react'
import { createRequire } from 'node:module'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useKeyboardHeight } from '../lib/keyboard'

const { act, create } = createRequire(new URL('../../desktop/package.json', import.meta.url))('react-test-renderer')
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, IS_REACT_NATIVE_TEST_ENVIRONMENT: true })

/** `now`: what the system itself says of it, apart from what it tells. */
const { heard, now } = vi.hoisted(() => ({ heard: new Map<string, (e: unknown) => void>(), now: { height: 0, visible: 0 } }))
vi.mock('one', () => {
  const values = { height: { get: () => now.height }, visible: { get: () => now.visible } }
  return {
    One: { Keyboard: { onEvent: (name: string, fn: (e: unknown) => void) => (heard.set(name, fn), () => void heard.delete(name)) } },
    useKeyboardValues: () => values
  }
})

const PAD = 302
let height: number
let drawn = 0
let screen: { unmount(): void }
const Sheet = () => {
  height = useKeyboardHeight()
  drawn++
  return null
}
const open = () => act(async () => void (screen = create(createElement(Sheet))))
const tell = (name: string, h?: number) => act(async () => heard.get(name)?.({ endCoordinates: { height: h } }))
const is = (h: number) => Object.assign(now, { height: h, visible: h ? 1 : 0 })

beforeEach(async () => {
  is(0)
  await open()
})
afterEach(() => act(async () => screen.unmount()))

it('makes room as the keyboard starts to come, and gives it back as it starts to go', async () => {
  await tell('keyboardWillShow', 301.6)
  expect(height).toBe(PAD)
  await tell('keyboardWillHide')
  expect(height).toBe(0)
})

it.each<[string, () => unknown]>([
  ['its start was missed', () => {}],
  ["the last one's end came after its start", async () => (await tell('keyboardWillShow', PAD), await tell('keyboardWillHide'))],
  ['it started without a height', () => tell('keyboardWillShow', 0)]
])('has the height of a keyboard that is up, also when %s', async (_, before) => {
  await before()
  is(PAD)
  await tell('keyboardDidShow', PAD)
  expect(height).toBe(PAD)
})

it('has the height of one that was up before the sheet', async () => {
  await act(async () => screen.unmount())
  is(PAD)
  await open()
  expect(height).toBe(PAD)
})

it.each([
  ['it went whole', ['keyboardWillHide', 'keyboardDidHide']],
  ['only its start to go was told', ['keyboardWillHide']],
  ['only its end was told', ['keyboardDidHide']]
])('a late "did show" after the keyboard has gone never raises the sheet: %s', async (_, went) => {
  await tell('keyboardWillShow', PAD)
  is(0)
  for (const name of went) await tell(name)
  await tell('keyboardDidShow', PAD)
  expect(height).toBe(0)
})

it('one put away while it still came leaves nothing, whatever is told on the way', async () => {
  is(PAD)
  await tell('keyboardWillShow', PAD)
  await tell('keyboardWillHide')
  await tell('keyboardDidShow', PAD)
  is(0)
  await tell('keyboardDidHide')
  expect(height).toBe(0)
})

it.each([
  ['of 0', 0],
  ['at all', undefined]
])("an iPad's or a hardware keyboard that tells no height %s leaves the sheet as it is", async (_, none) => {
  Object.assign(now, { height: 0, visible: 1 })
  const before = drawn
  await tell('keyboardWillShow', none)
  await tell('keyboardDidShow', none)
  expect(height).toBe(0)
  await tell('keyboardWillHide', none)
  await tell('keyboardDidHide', none)
  expect([height, drawn]).toEqual([0, before])
})

it('hears nothing once it is gone', async () => {
  await act(async () => screen.unmount())
  expect(heard.size).toBe(0)
  await open()
})

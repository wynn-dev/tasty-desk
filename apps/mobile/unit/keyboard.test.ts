// What the app takes the on-screen keyboard's height to be, whatever order iOS tells it in.
import { beforeEach, expect, it, vi } from 'vitest'
import { onKeyboard } from '../lib/keyboard'

const heard = vi.hoisted(() => new Map<string, (e: unknown) => void>())
vi.mock('one', () => ({ One: { Keyboard: { onEvent: (name: string, fn: (e: unknown) => void) => (heard.set(name, fn), () => void heard.delete(name)) } } }))

const tell = (name: string, height = 0) => heard.get(name)?.({ endCoordinates: { height } })
let height = 0
let off = () => {}
beforeEach(() => {
  off()
  height = 0
  off = onKeyboard((h) => (height = h))
})

it('makes room as the keyboard starts to come, and gives it back as it starts to go', () => {
  tell('keyboardWillShow', 301.6)
  expect(height).toBe(302)
  tell('keyboardWillHide')
  expect(height).toBe(0)
})

it.each([
  ['its start was missed', () => {}],
  ['the last one\'s end came after its start', () => (tell('keyboardWillShow', 302), tell('keyboardWillHide'))],
  ['it started without a height', () => tell('keyboardWillShow', 0)]
])('has the height of a keyboard that is up, also when %s', (_, before) => {
  before()
  tell('keyboardDidShow', 302)
  expect(height).toBe(302)
})

it('has none once it is gone, also when it was put away while it came', () => {
  tell('keyboardWillShow', 302)
  tell('keyboardWillHide')
  tell('keyboardDidShow', 302)
  tell('keyboardDidHide')
  expect(height).toBe(0)
})

it('hears nothing after it is let go', () => {
  off()
  expect(heard.size).toBe(0)
})

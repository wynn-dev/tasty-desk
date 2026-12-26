import { mkdirSync, mkdtempSync, readFileSync, rmdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { SentAction } from '../src/main/uncertain'

vi.mock('electron', () => ({ app: {}, safeStorage: {} }))
/** Ends the write that is on its way; it had its data when it began. */
let finish: (() => Promise<void>)[] = []
vi.mock('node:fs/promises', async (real) => {
  const fs = await real<typeof import('node:fs/promises')>()
  const writeFile = (...args: Parameters<typeof fs.writeFile>) =>
    new Promise<void>((done, fail) => finish.push(() => fs.writeFile(...args).then(done, fail)))
  return { ...fs, writeFile }
})

const home = mkdtempSync(join(tmpdir(), 'tasty-desk-settings-'))
process.env.TASTY_DESK_HOME = home
const file = join(home, 'state.json')
const onDisk = () => JSON.parse(readFileSync(file, 'utf8'))
const action = (id: string) => ({ id, operation: 'submit', at: 1 }) as unknown as SentAction
const ids = () => (onDisk().sent as SentAction[]).map((a) => a.id)

let store: typeof import('../src/main/settings').store
beforeEach(async () => {
  vi.resetModules()
  finish = []
  ;({ store } = await import('../src/main/settings'))
  store.flush()
})
afterEach(() => {
  store.flush() // nothing of this store is left to save during the next test
  rmSync(file, { force: true })
})
const writing = (n = 1) => expect.poll(() => finish.length, { timeout: 2000 }).toBe(n)

it('a change of settings does not hold up the app while the disk is slow', async () => {
  store.updateSettings({ flushIntervalMs: 50 })
  await writing()
  // on its way, and the app goes on
  expect(onDisk().settings.flushIntervalMs).toBe(33)
  await finish[0]!()
  await expect.poll(() => onDisk().settings.flushIntervalMs).toBe(50)
})

it('an order action is on disk at once, and an older save that ends later does not take it away', async () => {
  store.updateSettings({ flushIntervalMs: 50 })
  await writing()
  store.addSent(action('one'))
  expect(ids()).toEqual(['one'])
  await finish[0]!()
  await new Promise((r) => setTimeout(r, 50))
  expect(ids()).toEqual(['one'])
  expect(onDisk().settings.flushIntervalMs).toBe(50)
})

it('what changes while a save is on its way is saved after it', async () => {
  store.updateSettings({ flushIntervalMs: 50 })
  await writing()
  store.updateSettings({ flushIntervalMs: 60 })
  await new Promise((r) => setTimeout(r, 700)) // its own turn comes while the first is still writing
  expect(finish).toHaveLength(1)
  await finish[0]!()
  await writing(2)
  await finish[1]!()
  await expect.poll(() => onDisk().settings.flushIntervalMs).toBe(60)
})

it('an order action that could not be saved stays unsaved, whatever else ends, until it is on disk', async () => {
  store.updateSettings({ flushIntervalMs: 50 })
  await writing()
  mkdirSync(`${file}.tmp`)
  const error = vi.spyOn(console, 'error').mockImplementation(() => {})
  store.addSent(action('two'))
  expect(store.unsaved).toBe(true)
  await finish[0]!()
  await new Promise((r) => setTimeout(r, 50))
  expect(store.unsaved).toBe(true)
  rmdirSync(`${file}.tmp`)
  await expect.poll(() => store.unsaved, { timeout: 4000 }).toBe(false)
  expect(ids()).toEqual(['two'])
  error.mockRestore()
})

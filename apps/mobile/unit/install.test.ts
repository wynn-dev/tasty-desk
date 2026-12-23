// A new install says once that it knows of no earlier sends. An update and an
// ordinary re-pair find what was saved, and say nothing.
import { beforeEach, expect, it, vi } from 'vitest'

const disk = vi.hoisted(() => new Map<string, string>())
vi.mock('one', () => ({
  One: {
    Storage: {
      getItem: (k: string) => disk.get(k) ?? null,
      setItem: (k: string, v: string) => void disk.set(k, v),
      removeItem: (k: string) => void disk.delete(k),
      getAllKeys: () => [...disk.keys()]
    }
  }
}))

/** The app is opened: whether it has the note to show once it is paired. */
async function open() {
  vi.resetModules()
  return import('../lib/install')
}
beforeEach(() => disk.clear())

it('a new install has it to say until it was said, over restarts and whatever else is saved meanwhile', async () => {
  expect((await open()).newInstall.get()).toBe(true)
  disk.set('td.settings', '{}')
  disk.set('td.pairing', '{}')
  const app = await open()
  expect(app.newInstall.get()).toBe(true)
  app.setNewInstall(false)
  expect(app.newInstall.get()).toBe(false)
  expect((await open()).newInstall.get()).toBe(false)
})

it.each(['td.pairing', 'td.sent', 'td.settings'])('an update from a version that did not look, with %s saved, says nothing', async (key) => {
  disk.set(key, '[]')
  expect((await open()).newInstall.get()).toBe(false)
})

it('paired again: nothing, though unpairing removed the pairing', async () => {
  disk.set('td.pairing', '{}')
  await open()
  disk.delete('td.pairing')
  expect((await open()).newInstall.get()).toBe(false)
})

it('the app deleted and installed again says it again', async () => {
  ;(await open()).setNewInstall(false)
  disk.clear()
  expect((await open()).newInstall.get()).toBe(true)
})

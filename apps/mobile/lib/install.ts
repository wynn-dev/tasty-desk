// Whether the app was just installed. Deleting it deleted what it had saved,
// the record of what it sent (lib/sent.ts) included, so a new install says once,
// when it is paired, that it cannot know. An update finds what was saved before.
import { One } from 'one'
import { readJson, stored, writeJson } from './persist'
import { createStore } from './store'

const KEY = 'td.install'

/** Looked at as the app starts, before it saves anything else. `new` stays saved until it was said. */
function isNew(): boolean {
  const saved = readJson<'new' | 'known'>(KEY)
  if (saved) return saved === 'new'
  const found = One.Storage.getAllKeys().some((k) => k.startsWith(stored('td.')))
  writeJson(KEY, found ? 'known' : 'new')
  return !found
}

export const newInstall = createStore(isNew())

export function setNewInstall(is: boolean) {
  writeJson(KEY, is ? 'new' : 'known')
  newInstall.set(is)
}

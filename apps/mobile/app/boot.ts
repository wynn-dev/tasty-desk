// Runs before the first render (imported first by the route): the launch
// cache fills the stores synchronously so the first frame has content, and
// the lock decides whether that frame is covered.
import { setUserScheme } from 'one'
import { loadCache } from '../lib/cache'
import { initLock } from '../lib/lock'
import { settings } from '../lib/state'
import '../lib/followSymbol'
import '../lib/recentSymbols'

export const cached = loadCache()
initLock()

// the keyboard, the sheets and the status bar follow the app's Appearance too; iOS's own Face ID prompt follows the iPhone
let shown = settings.get().appearance
setUserScheme(shown)
settings.subscribe(() => {
  const { appearance } = settings.get()
  if (appearance !== shown) setUserScheme((shown = appearance))
})

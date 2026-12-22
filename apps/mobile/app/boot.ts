// Runs before the first render (imported first by the route): the launch
// cache fills the stores synchronously so the first frame has content, and
// the lock decides whether that frame is covered.
import { loadCache } from '../lib/cache'
import { conn } from '../lib/conn'
import { initLock } from '../lib/lock'

export const cached = loadCache()
initLock(!!conn.get().pairing)

// App lock: Face ID / Touch ID on open and after N idle minutes. Never a
// password. If the phone has no biometrics enrolled, the lock cannot be
// enforced and Settings says so (the trade key still needs biometrics).
import { One } from 'one'
import { authenticate, biometry } from './device'
import { settings } from './state'
import { createStore } from './store'

export interface LockState {
  locked: boolean
  prompting: boolean
  message?: string
}

export const lock = createStore<LockState>({ locked: false, prompting: false })

let lastActivity = Date.now()
let backgroundAt = 0

export function initLock(paired: boolean) {
  const shouldLock = paired && settings.get().lockOnOpen && biometry().available
  lock.set({ locked: shouldLock, prompting: false })
}

export function noteActivity() {
  lastActivity = Date.now()
}

function idleLimitMs() {
  const m = settings.get().lockAfterMinutes
  return m > 0 ? m * 60_000 : Infinity
}

export function lockNow() {
  if (!biometry().available) return
  lock.set((s) => (s.locked ? s : { locked: true, prompting: false }))
}

export async function unlock(): Promise<void> {
  const s = lock.get()
  if (!s.locked || s.prompting) return
  lock.set({ ...s, prompting: true, message: undefined })
  const r = await authenticate('Unlock Tasty Desk')
  if (r === 'ok' || r === 'unavailable') {
    lastActivity = Date.now()
    lock.set({ locked: false, prompting: false })
  } else {
    lock.set({ locked: true, prompting: false, message: r === 'failed' ? 'Not recognized. Try again.' : undefined })
  }
}

/** Lock after idle time in the foreground or in the background. */
export function watchLock(): () => void {
  const timer = setInterval(() => {
    if (!lock.get().locked && Date.now() - lastActivity >= idleLimitMs()) lockNow()
  }, 15_000)
  const off = One.AppState.subscribe((state) => {
    if (state === 'background') {
      backgroundAt = Date.now()
      return
    }
    if (state === 'active' && backgroundAt) {
      const away = Date.now() - backgroundAt
      backgroundAt = 0
      if (away >= idleLimitMs() || Date.now() - lastActivity >= idleLimitMs()) lockNow()
      if (lock.get().locked) void unlock()
      else lastActivity = Date.now()
    }
  })
  return () => {
    clearInterval(timer)
    off()
  }
}

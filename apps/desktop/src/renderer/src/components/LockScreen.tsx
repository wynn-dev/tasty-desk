import { useEffect, useLayoutEffect, useState } from 'react'
import { tasty } from '../api'
import { fmtTimeET } from '../format'
import { useLock, useStatus, useUpdates } from '../store/app'
import { Layer } from './Modal'

const REASON: Record<string, string> = {
  launch: 'Unlock to show your account.',
  idle: 'Locked after a period without activity.',
  sleep: 'Locked while your Mac was asleep.',
  screen: 'Locked with your screen.',
  manual: 'Your account stays hidden until you unlock.'
}

/**
 * Covers the window while the app is locked. The desk keeps running behind it
 * (quotes stream, layouts stay mounted) but nothing of the account is visible.
 */
export function LockScreen() {
  const lock = useLock()
  const status = useStatus()
  const updating = useUpdates()?.server?.restarting
  const locked = !!lock?.locked
  const [now, setNow] = useState(Date.now())

  useEffect(() => {
    if (!locked) return
    setNow(Date.now())
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [locked])

  const unlock = () => {
    if (!lock?.authenticating) void tasty.unlock()
  }

  // Keep keys out of the mounted desk, including its window-level shortcuts.
  useLayoutEffect(() => {
    if (!locked) return
    const onKey = (e: KeyboardEvent) => {
      e.stopImmediatePropagation()
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault()
        if (!e.repeat && !e.metaKey && !e.ctrlKey && !e.altKey) unlock()
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [locked, lock?.authenticating])

  if (!locked) return null
  const server = status?.server
  const up = server?.state === 'connected'
  const method = lock.touchId ? 'Touch ID' : 'your Mac password'
  return (
    <Layer rank={2} className="lock-screen" tabIndex={-1} role="dialog" aria-modal="true" aria-label="Tasty Desk is locked">
      <div className="lock-card">
        <svg className="lock-glyph" width="28" height="28" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1} aria-hidden="true">
          <path d="M4 7.5h8v6H4zM5.75 7.5V5.25a2.25 2.25 0 0 1 4.5 0V7.5M8 10v1.5" />
        </svg>
        <h1>Tasty Desk is locked</h1>
        <p className="muted">{REASON[lock.reason ?? 'manual'] ?? REASON.manual}</p>
        <button className="primary lock-unlock" data-safe disabled={lock.authenticating} onClick={unlock}>
          {lock.authenticating ? `Waiting for ${method}…` : `Unlock with ${method}`}
        </button>
        {lock.error && <p className="lock-error">{lock.error}</p>}
      </div>
      <div className="lock-foot">
        <span className={`conn conn-${up ? 'connected' : server?.state === 'connecting' ? 'connecting' : 'disconnected'}`}>
          <i />
          {up ? 'Server connected' : updating ? 'Server is updating' : server?.state === 'unpaired' ? 'Not paired' : 'Server offline'}
        </span>
        <span className="clock">{fmtTimeET(now)} ET</span>
      </div>
    </Layer>
  )
}

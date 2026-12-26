import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent } from 'react'
import { HOLD_WORDS, releasePage, updateWords, type RestartHold } from '@shared/update'
import { tasty } from '../api'
import { updateOpenBox, useLock, useUpdate } from '../store/app'
import { place } from './Alerts'
import { cleanError, Icon } from './common'

/** In the status bar, only once a newer version can be installed, or was not when it should have been. */
export function UpdateButton() {
  const open = updateOpenBox.use()
  const s = useUpdate()
  const kept = s?.fail === 'kept'
  if (s?.step !== 'ready' && !kept) return null
  return (
    <button className="update-btn" data-updates aria-expanded={open} title={kept ? 'The new version was not installed' : 'A newer version is ready'} onClick={() => updateOpenBox.set(!open)}>
      Update
    </button>
  )
}

/** What there is to update, opened from the status bar or with Check for Updates… */
export function Updates() {
  const open = updateOpenBox.use()
  const locked = useLock()?.locked
  useEffect(() => tasty.on('showUpdate', () => updateOpenBox.set(true)), [])
  // locking closes it; what is to be said at the start waits for the unlock
  useEffect(() => (locked ? undefined : () => updateOpenBox.set(false)), [locked])
  return open && !locked ? <UpdateBox /> : null
}

function UpdateBox() {
  const s = useUpdate()
  const box = useRef<HTMLDivElement>(null)
  /** what a restart would cut into, once it was asked for */
  const [holds, setHolds] = useState<RestartHold[]>([])
  const [restarting, setRestarting] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const close = () => updateOpenBox.set(false)

  useLayoutEffect(() => {
    const back = document.activeElement as HTMLElement | null
    const el = box.current!
    el.focus({ preventScroll: true })
    return () => {
      if (el.contains(document.activeElement) || document.activeElement === document.body) back?.focus({ preventScroll: true })
    }
  }, [])
  useEffect(() => {
    const away = (e: PointerEvent) => !box.current?.contains(e.target as Element) && !(e.target as Element).closest('[data-updates]') && close()
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && !e.defaultPrevented && close()
    window.addEventListener('pointerdown', away, true)
    window.addEventListener('keydown', esc)
    window.addEventListener('resize', close)
    return () => (window.removeEventListener('pointerdown', away, true), window.removeEventListener('keydown', esc), window.removeEventListener('resize', close))
  }, [])
  if (!s) return null

  const update = async (e: MouseEvent) => {
    // a double-click must not answer the question that takes this button's place
    if (e.detail > 1) return
    setRestarting(true)
    setErr(null)
    try {
      const open = await tasty.restartToUpdate(holds)
      if (!open.length) return
      // all that is said now is accepted with the next press
      setHolds((had) => [...new Set([...had, ...open])])
    } catch (e) {
      setErr(cleanError(e))
    }
    setRestarting(false)
  }
  const [is, next] = updateWords(s)
  const busy = s.step === 'checking' || s.step === 'downloading'
  return (
    <div ref={box} className="alert-list update-box" role="dialog" aria-label="Updates" tabIndex={-1} style={place(document.querySelector('.update-btn'), 340)}>
      <h2>
        Updates
        <button className="icon" aria-label="Close" onClick={close}>
          <Icon name="close" />
        </button>
      </h2>
      <div className="update-half">
        <b>Mac app</b>
        <span className="update-versions">
          {s.version}
          {s.next && (
            <>
              {' → '}
              <b>{s.next}</b>
            </>
          )}
        </span>
        <p role="status">
          <span className={s.step === 'failed' ? 'update-failed' : 'update-is'}>{is}</span> {next}
          {s.next && (
            <>
              {' '}
              <a href={releasePage(s.next)} target="_blank" rel="noreferrer">
                What’s new
              </a>
            </>
          )}
        </p>
      </div>
      {s.step === 'ready' && holds.map((h) => (
        <p key={h} className="warn-box" role="alert">
          {HOLD_WORDS[h]}
        </p>
      ))}
      {err && (
        <div className="error-box" role="alert">
          {err}
        </div>
      )}
      {s.step !== 'never' && (
        <div className="update-foot">
          <label className="check">
            <input type="checkbox" checked={s.auto} onChange={(e) => tasty.setAutoUpdate(e.target.checked)} />
            Update automatically
          </label>
          {s.step === 'ready' ? (
            <button className="primary" disabled={restarting} onClick={(e) => void update(e)}>
              {restarting ? 'Restarting…' : holds.length ? 'Restart anyway' : 'Update'}
            </button>
          ) : (
            <button disabled={busy} onClick={() => tasty.checkUpdate()}>
              {s.step === 'failed' ? 'Try again' : 'Check now'}
            </button>
          )}
        </div>
      )}
    </div>
  )
}

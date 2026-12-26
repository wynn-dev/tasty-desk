import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent, type ReactNode } from 'react'
import { anyNewer, HOLD_WORDS, releasePage, SERVER_BY_HAND, serverNext, serverWords, toUpdate, updateWords, type RestartHold } from '@shared/update'
import { tasty } from '../api'
import { updateOpenBox, useLock, useUpdates } from '../store/app'
import { place } from './Alerts'
import { cleanError, Icon } from './common'

/** In the status bar, only while there is something newer (an app that can be installed, or a server), or an app that was not installed when it should have been. */
export function UpdateButton() {
  const open = updateOpenBox.use()
  const u = useUpdates()
  const kept = u?.app.fail === 'kept'
  if (!u || !(anyNewer(u) || kept || u.server?.busy)) return null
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

/** One line: what runs, what comes, and how it stands. */
function Half({ name, version, next, children }: { name: string; version?: string; next?: string; children: ReactNode }) {
  return (
    <section className="update-half" aria-label={name}>
      <b>{name}</b>
      <span className="update-versions">
        {version}
        {next && (
          <>
            {' → '}
            <b>{next}</b>
          </>
        )}
      </span>
      <div role="status">{children}</div>
    </section>
  )
}

function Command({ text }: { text: string }) {
  const [copied, setCopied] = useState(false)
  return (
    <div className="update-command">
      <code>{text}</code>
      <button className="small" onClick={() => (tasty.copyText(text), setCopied(true))}>
        {copied ? 'Copied' : 'Copy'}
      </button>
    </div>
  )
}

function UpdateBox() {
  const u = useUpdates()
  const box = useRef<HTMLDivElement>(null)
  /** what a restart would cut into, once it was asked for */
  const [holds, setHolds] = useState<RestartHold[]>([])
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
  if (!u) return null

  const { app, server } = u
  const update = async (e: MouseEvent, appOnly = false) => {
    // a double-click must not answer the question that takes this button's place
    if (e.detail > 1) return
    setErr(null)
    try {
      const open = await tasty.updateNow(holds, appOnly)
      // all that is said now is accepted with the next press
      setHolds((had) => (open.length ? [...new Set([...had, ...open])] : []))
    } catch (e) {
      setErr(cleanError(e))
    }
  }
  const [is, next] = u.both ? ['Ready.', 'It is installed once the server is done.'] : updateWords(app)
  const words = server && serverWords(u)
  const can = toUpdate(u)
  const updating = u.both || !!server?.busy || !!server?.restarting
  const looking = app.step === 'checking' || app.step === 'downloading'
  /** the server was tried: the app need not wait for it */
  const alone = can.server && can.app && !!words?.failed
  return (
    <div ref={box} className="alert-list update-box" role="dialog" aria-label="Updates" tabIndex={-1} style={place(document.querySelector('.update-btn'), 340)}>
      <h2>
        Updates
        <button className="icon" aria-label="Close" onClick={close}>
          <Icon name="close" />
        </button>
      </h2>
      <Half name="Mac app" version={app.version} next={app.next}>
        <span className={app.step === 'failed' ? 'update-failed' : 'update-is'}>{is}</span> {next}
        {app.next && <WhatsNew version={app.next} />}
        {app.step !== 'never' && (
          <label className="check">
            <input type="checkbox" checked={app.auto} onChange={(e) => tasty.setAutoUpdate(e.target.checked)} />
            Update automatically
          </label>
        )}
      </Half>
      {words && (
        <Half name="Server" version={server.version} next={serverNext(u)}>
          <span className={words.failed ? 'update-failed' : 'update-is'}>{words.is}</span> {words.next}
          {serverNext(u) && serverNext(u) !== app.next && <WhatsNew version={serverNext(u)!} />}
          {words.command && <Command key={words.command} text={words.command} />}
          {words.command === SERVER_BY_HAND && (
            <a href="https://github.com/wynn-dev/tasty-desk#3-run-it" target="_blank" rel="noreferrer">
              If it runs system-wide
            </a>
          )}
        </Half>
      )}
      {!updating && holds.map((h) => (
        <p key={h} className="warn-box" role="alert">
          {HOLD_WORDS[h]}
        </p>
      ))}
      {err && (
        <div className="error-box" role="alert">
          {err}
        </div>
      )}
      {can.server && !updating ? (
        <p className="update-note">{can.app ? 'Server and app restart for a moment.' : 'The server restarts for a moment.'} An order that is reviewed but not sent has to be reviewed again.</p>
      ) : (
        app.step === 'ready' && !updating && <p className="update-note">Tasty Desk restarts for a moment.</p>
      )}
      <div className="update-foot">
        {updating ? (
          <button disabled>Updating…</button>
        ) : alone ? (
          <>
            <button onClick={(e) => void update(e)}>Try both again</button>
            <button className="primary" onClick={(e) => void update(e, true)}>
              {holds.length ? 'Restart anyway' : 'Update the app'}
            </button>
          </>
        ) : can.server || app.step === 'ready' ? (
          <button className="primary" onClick={(e) => void update(e)}>
            {holds.length ? 'Restart anyway' : can.server && can.app ? 'Update both' : 'Update'}
          </button>
        ) : (
          <button disabled={looking} onClick={() => tasty.checkUpdate()}>
            {app.step === 'failed' ? 'Try again' : 'Check now'}
          </button>
        )}
      </div>
    </div>
  )
}

function WhatsNew({ version }: { version: string }) {
  return (
    <>
      {' '}
      <a href={releasePage(version)} target="_blank" rel="noreferrer">
        What’s new
      </a>
    </>
  )
}

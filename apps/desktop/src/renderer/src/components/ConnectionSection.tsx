import { useEffect, useRef, useState } from 'react'
import type { ConnState, Env, ServerLinkStatus } from '@shared/types'
import { tasty } from '../api'
import { closeSettings, settingsScreen, showSettings } from '../settingsScreen'
import { useStatus, useUpdates } from '../store/app'
import { Box } from '../store/box'
import { cleanError } from './common'

const ENV_NAME: Record<Env | 'unknown', string> = { mock: 'Simulator', sandbox: 'Sandbox', production: 'Live (real money)', unknown: 'Unknown (not reported by the server yet)' }

function fp(hex?: string) {
  return hex ? (hex.toUpperCase().match(/.{2}/g) ?? []).slice(0, 8).join(':') + '…' : ''
}

function State({ state }: { state: ConnState | 'unpaired' }) {
  const s: ConnState = state === 'unpaired' ? 'disconnected' : state
  const label = state === 'unpaired' ? 'not paired' : state
  return (
    <span className={`conn conn-${s}`}>
      <i />
      {label}
    </span>
  )
}

/** `open`: this window asked by itself to be paired, and stops once another window has done it. */
const asking = new Box<'not yet' | 'open' | 'done'>('not yet')

/** A window that finds no server paired opens Settings to do it: once, and not over what is open there. */
export function useAskToPair() {
  const state = useStatus()?.server?.state
  const at = settingsScreen.use()
  useEffect(() => {
    const was = asking.get()
    if (was === 'not yet' && state === 'unpaired') {
      if (!at) showSettings('connection')
      if (!at || at.section === 'connection') asking.set(at ? 'done' : 'open')
    } else if (was === 'open' && (!at || state === 'connected')) {
      asking.set('done')
      if (at?.section === 'connection') closeSettings()
    }
  }, [state, at])
}

/** The server this app runs against: how the connection stands, what this device may do there, and pairing. */
export function ConnectionSection() {
  const status = useStatus()
  const updates = useUpdates()
  const server: ServerLinkStatus = status?.server ?? { state: 'unpaired', permissions: [] }
  const paired = server.state !== 'unpaired'
  const connected = server.state === 'connected'
  const updating = !!updates?.server?.restarting && !connected
  const [again, setAgain] = useState(false)
  const pairing = again || !paired
  const [linkOrCode, setLinkOrCode] = useState('')
  const [url, setUrl] = useState(server.url ?? '')
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [msg, setMsg] = useState<string | null>(null)

  const isLink = linkOrCode.trim().toLowerCase().startsWith('tastydesk:')

  const run = async (fn: () => Promise<unknown>, done?: string) => {
    setBusy(true)
    setErr(null)
    setMsg(null)
    try {
      await fn()
      if (done) setMsg(done)
    } catch (e) {
      setErr(cleanError(e))
    } finally {
      setBusy(false)
    }
  }

  const pair = () =>
    run(
      async () => {
        asking.set('done') // Keep the result and permissions visible for a user-initiated pairing.
        setAgain(true) // until it is done: the server is there before that
        await tasty.pairServer(isLink ? { link: linkOrCode, name } : { url, code: linkOrCode, name })
        setAgain(false)
        setLinkOrCode('')
      },
      'Paired.'
    )

  // The button that asked for the form is gone with the press.
  const code = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (pairing && document.activeElement === document.body) code.current?.focus()
  }, [pairing])

  const canTrade = server.permissions.includes('trade')
  const canReview = server.permissions.includes('preview')
  const grant = `tdsrv devices grant ${server.deviceId}`
  return (
    <>
        {!paired && (
          <p className="set-lead">
            Tasty Desk runs against your own Tasty Desk server, which holds the tastytrade login and streams to this app.
            No brokerage secrets are stored here.
          </p>
        )}

        {paired && (
          <dl className="server-info">
            <dt>Server</dt>
            <dd>
              <State state={server.state} /> {server.serverName ? `${server.serverName} · ` : ''}
              <code>{server.url}</code>
              {server.serverVersion ? <span className="muted"> v{server.serverVersion}</span> : null}
            </dd>
            {connected && status && (
              <>
                <dt>Market</dt>
                <dd>
                  {ENV_NAME[status.env]}
                  {!status.hasCredentials && <span className="muted"> · the server has no tastytrade login (run tdsrv login there)</span>}
                </dd>
              </>
            )}
            <dt>This device</dt>
            <dd>
              {server.deviceName ? `${server.deviceName} · ` : ''}
              <code>{server.deviceId}</code>
            </dd>
            <dt>Permissions</dt>
            <dd className="server-perms">{server.permissions.length ? server.permissions.join(', ') : connected ? 'none' : '—'}</dd>
            {server.pinnedFingerprint && (
              <>
                <dt>Certificate</dt>
                <dd title={server.pinnedFingerprint}>pinned {fp(server.pinnedFingerprint)}</dd>
              </>
            )}
          </dl>
        )}
        {updating && <p className="muted">The server is updating. It restarts and comes back by itself.</p>}
        {paired && !updating && server.error && !connected && server.error !== err && <p className="error-box">{server.error}</p>}
        {connected && !canReview && !pairing && (
          <p className="muted">
            This device cannot review orders, and an order is sent only after a review. To allow reviews, on the server run <code>{grant} preview</code>.
            {!canTrade && (
              <>
                {' '}
                To allow sending as well, run <code>{grant} preview trade modify</code>.
              </>
            )}
          </p>
        )}
        {connected && canReview && !canTrade && !pairing && (
          <p className="muted">
            This device can review orders but not send them. To allow it, on the server run <code>{grant} trade modify</code>.
          </p>
        )}

        {connected && canTrade && !server.permissions.includes('modify') && !pairing && (
          <p className="muted">
            This device cannot change or cancel orders. To allow it, on the server run <code>{grant} modify</code>.
          </p>
        )}

        {pairing ? (
          // Enter in a field pairs, once: a held key does not try the code again.
          <form
            id="pair-form"
            onKeyDown={(e) => e.key === 'Enter' && e.repeat && e.preventDefault()}
            onSubmit={(e) => {
              e.preventDefault()
              void pair()
            }}
          >
            {server.deviceId ? (
              <p className="set-lead">
                Pairing again creates a new device with only the permissions in the code. The old device stays listed
                on its server, where you can revoke it. To change permissions on this device, use{' '}
                <code>tdsrv devices grant</code> or <code>tdsrv devices deny</code>.
              </p>
            ) : (
              <ol className="help">
                <li>
                  On the server, run <code>tdsrv pair</code>.
                </li>
                <li>Paste the link it prints, or enter the server URL and the code.</li>
              </ol>
            )}
            <label>
              Pairing link or code
              <input
                ref={code}
                name="pair-input"
                data-first
                data-safe={paired ? undefined : true}
                value={linkOrCode}
                onChange={(e) => setLinkOrCode(e.target.value)}
                placeholder="tastydesk://pair?… or 7KQ2M-9XD4P"
                autoComplete="off"
                spellCheck={false}
              />
            </label>
            {!isLink && (
              <label>
                Server URL
                <input name="server-url" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://desk.example.com or http://100.x.y.z:7420" spellCheck={false} />
              </label>
            )}
            <label>
              Name for this device
              <input name="device-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="Defaults to this computer's name" />
            </label>
          </form>
        ) : null}

        {msg && <p className="ok-box">{msg}</p>}
        {err && <p className="error-box">{err}</p>}
        <div className="set-actions">
          {pairing && (
            <button className="primary" type="submit" form="pair-form" disabled={busy || !linkOrCode.trim()}>
              {busy ? 'Pairing…' : 'Pair'}
            </button>
          )}
          {pairing && paired && (
            <button disabled={busy} onClick={() => (setErr(null), setAgain(false))}>
              Cancel
            </button>
          )}
          {paired && !connected && !pairing && (
            <button disabled={busy} onClick={() => void run(() => tasty.reconnectServer())}>
              Reconnect
            </button>
          )}
          {paired && !pairing && (
            <button
              disabled={busy}
              onClick={() => {
                setMsg(null)
                setErr(null)
                setUrl(server.url ?? '')
                setAgain(true)
              }}
            >
              Pair again…
            </button>
          )}
          {paired && (
            <button
              className="danger"
              disabled={busy}
              onClick={() => {
                if (confirm('Forget this server? This device must be paired again to reconnect.')) void run(() => tasty.forgetServer(), undefined)
              }}
            >
              Forget server
            </button>
          )}
        </div>
    </>
  )
}

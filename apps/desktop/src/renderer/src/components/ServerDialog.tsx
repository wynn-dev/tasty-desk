import { useState } from 'react'
import type { LockSettings } from '@shared/desktop'
import type { ConnState, Env, ServerLinkStatus } from '@shared/types'
import { tasty } from '../api'
import { lockBox, settingsBox, useLock, useSettings, useStatus, useUpdates } from '../store/app'
import { cleanError } from './common'
import { Modal } from './Modal'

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

const IDLE_CHOICES = [1, 2, 5, 10, 15, 30, 60, 0]

/** App lock preferences for this Mac (kept here, not on the server). */
function AppLockSettings({ onError }: { onError: (e: string | null) => void }) {
  const lock = useLock()
  if (!lock) return null
  const s = lock.settings
  const set = (patch: Partial<LockSettings>) => {
    lockBox.set({ ...lock, settings: { ...s, ...patch } })
    onError(null)
    void tasty.updateLock(patch).then(
      (next) => lockBox.set(next),
      (e) => {
        // Weakening it takes Touch ID; refused, the old settings stand.
        const cur = lockBox.get()
        if (cur) lockBox.set({ ...cur, settings: s })
        onError(cleanError(e))
      }
    )
  }
  const method = lock.touchId ? 'Touch ID' : 'your Mac password'
  return (
    <fieldset className="lock-settings">
      <legend>This Mac</legend>
      <label className="check">
        <input type="checkbox" name="lock-enabled" checked={s.enabled} onChange={(e) => set({ enabled: e.target.checked })} />
        Lock with {method} at launch, on sleep and when idle
      </label>
      <div className="lock-row">
        <span className="muted">Lock after</span>
        <select name="lock-idle" value={s.idleMinutes} disabled={!s.enabled} onChange={(e) => set({ idleMinutes: Number(e.target.value) })}>
          {IDLE_CHOICES.map((m) => (
            <option key={m} value={m}>
              {m === 0 ? 'never (sleep and screen lock only)' : `${m} min without activity`}
            </option>
          ))}
        </select>
      </div>
      <div className="lock-row">
        <span className="muted">Orders</span>
        <select name="lock-orders" value={s.orderAuth} onChange={(e) => set({ orderAuth: e.target.value as LockSettings['orderAuth'] })}>
          <option value="every">{method} for every send, change and cancel</option>
          <option value="unlock">{method} once per unlock</option>
        </select>
      </div>
    </fieldset>
  )
}

/** Server settings: pairing, connection and device status, read-only, app lock. */
export function ServerDialog({ onPair, onClose }: { onPair: () => void; onClose: () => void }) {
  const status = useStatus()
  const updates = useUpdates()
  const settings = useSettings()
  const server: ServerLinkStatus = status?.server ?? { state: 'unpaired', permissions: [] }
  const paired = server.state !== 'unpaired'
  const connected = server.state === 'connected'
  const updating = !!updates?.server?.restarting && !connected
  const [pairing, setPairing] = useState(!paired)
  const [linkOrCode, setLinkOrCode] = useState('')
  const [url, setUrl] = useState(server.url ?? '')
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [msg, setMsg] = useState<string | null>(null)

  const isLink = linkOrCode.trim().toLowerCase().startsWith('tastydesk:')

  const run = async (fn: () => Promise<unknown>, done?: string, close = false) => {
    setBusy(true)
    setErr(null)
    setMsg(null)
    try {
      await fn()
      if (done) setMsg(done)
      if (close) onClose()
    } catch (e) {
      setErr(cleanError(e))
    } finally {
      setBusy(false)
    }
  }

  const pair = () =>
    run(
      async () => {
        onPair() // Keep the result and permissions visible for a user-initiated pairing.
        await tasty.pairServer(isLink ? { link: linkOrCode, name } : { url, code: linkOrCode, name })
        setPairing(false)
        setLinkOrCode('')
      },
      'Paired.'
    )

  const canTrade = server.permissions.includes('trade')
  const canReview = server.permissions.includes('preview')
  const grant = `tdsrv devices grant ${server.deviceId}`
  return (
    <Modal className="server-dialog" label="Server" onEscape={onClose} onBackdrop={onClose}>
        <h2>Server</h2>
        <p className="muted">
          Tasty Desk runs against your own Tasty Desk server, which holds the tastytrade login and streams to this app.
          No brokerage secrets are stored here.
        </p>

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
              <p className="muted">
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
                name="pair-input"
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

        {connected && (
          <label className="check" title={status?.readOnlyLocked ? 'Locked on the server' : undefined}>
            <input
              type="checkbox"
              name="read-only"
              checked={!!settings?.readOnly}
              disabled={!!status?.readOnlyLocked}
              onChange={(e) => {
                const readOnly = e.target.checked
                const cur = settingsBox.get()
                if (cur) settingsBox.set({ ...cur, readOnly })
                setErr(null)
                void tasty.updateSettings({ readOnly }).then(
                  (next) => settingsBox.set(next),
                  (x) => {
                    setErr(cleanError(x))
                    void tasty.settings().then((next) => settingsBox.set(next))
                  }
                )
              }}
            />
            Read-only mode: review orders, never send, change or cancel
            {status?.readOnlyLocked && <span className="muted"> (locked by the server)</span>}
          </label>
        )}

        <AppLockSettings onError={setErr} />

        {msg && <p className="ok-box">{msg}</p>}
        {err && <p className="error-box">{err}</p>}
        <div className="modal-actions">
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
          {paired && !pairing && (
            <button
              disabled={busy}
              onClick={() => {
                setMsg(null)
                setErr(null)
                setUrl(server.url ?? '')
                setPairing(true)
              }}
            >
              Pair again…
            </button>
          )}
          <span className="spacer" />
          {paired && !connected && !pairing && (
            <button disabled={busy} onClick={() => void run(() => tasty.reconnectServer())}>
              Reconnect
            </button>
          )}
          <button onClick={onClose}>{pairing ? 'Cancel' : 'Close'}</button>
          {pairing && (
            <button className="primary" type="submit" form="pair-form" disabled={busy || !linkOrCode.trim()}>
              {busy ? 'Pairing…' : 'Pair'}
            </button>
          )}
        </div>
    </Modal>
  )
}

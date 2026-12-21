import { useState } from 'react'
import type { Env } from '@shared/types'
import { tasty } from '../api'
import { useSettings, useStatus } from '../store/app'
import { cleanError } from './common'

export function ConnectionDialog({ onClose }: { onClose: () => void }) {
  const status = useStatus()
  const settings = useSettings()
  const [env, setEnv] = useState<Env>(status?.env ?? 'mock')
  const [secret, setSecret] = useState('')
  const [refresh, setRefresh] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true)
    setErr(null)
    try {
      await fn()
      onClose()
    } catch (e) {
      setErr(cleanError(e))
    } finally {
      setBusy(false)
    }
  }

  const switchingOnly = env !== 'mock' && !secret && !refresh
  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal">
        <h2>Connection</h2>
        <div className="seg big">
          {(['mock', 'sandbox', 'production'] as Env[]).map((e) => (
            <button key={e} className={env === e ? 'on' : ''} onClick={() => setEnv(e)}>
              {e === 'mock' ? 'Simulator' : e === 'sandbox' ? 'Sandbox' : 'Live'}
            </button>
          ))}
        </div>

        {env === 'mock' ? (
          <p className="muted">
            The simulator runs a synthetic market locally. It needs no account, so you can learn the app and test layouts
            without risk.
          </p>
        ) : (
          <>
            {env === 'production' && <p className="warn-box">Live trading. Orders placed here use real money.</p>}
            <ol className="help">
              <li>
                On my.tastytrade.com go to <b>Manage → My Profile → API → OAuth Applications</b> and create an app (scopes{' '}
                <code>read</code>, <code>trade</code>). Save the <b>client secret</b>. It is shown once.
              </li>
              <li>
                Click <b>Manage → Create Grant</b> to get a <b>refresh token</b>.
              </li>
              <li>Paste both below. They are encrypted with your macOS keychain and never leave this Mac.</li>
            </ol>
            <label>
              Client secret
              <input type="password" value={secret} onChange={(e) => setSecret(e.target.value)} autoComplete="off" />
            </label>
            <label>
              Refresh token
              <input type="password" value={refresh} onChange={(e) => setRefresh(e.target.value)} autoComplete="off" />
            </label>
            {switchingOnly && <p className="muted">Leave blank to use credentials already saved for {env}.</p>}
          </>
        )}

        <label className="check">
          <input
            type="checkbox"
            checked={!!settings?.readOnly}
            onChange={(e) => void tasty.updateSettings({ readOnly: e.target.checked })}
          />
          Read-only mode: review orders, never send, change or cancel
        </label>

        {err && <p className="error-box">{err}</p>}
        <div className="modal-actions">
          {status?.hasCredentials && status.env !== 'mock' && env === status.env && (
            <button className="danger" disabled={busy} onClick={() => void run(() => tasty.clearCredentials())}>
              Forget credentials
            </button>
          )}
          <span className="spacer" />
          <button onClick={onClose}>Cancel</button>
          <button
            className="primary"
            disabled={busy}
            onClick={() =>
              void run(() =>
                env === 'mock' || switchingOnly
                  ? tasty.setEnv(env)
                  : tasty.setCredentials({ env, clientSecret: secret, refreshToken: refresh })
              )
            }
          >
            {busy ? 'Connecting…' : 'Connect'}
          </button>
        </div>
      </div>
    </div>
  )
}

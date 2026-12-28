import { useState } from 'react'
import { tasty } from '../api'
import { settingsBox, useNews, useSettings, useStatus } from '../store/app'
import { cleanError } from './common'
import { Field } from './SettingsParts'

/** What holds for orders and alerts as a whole: whether any order may be sent, and whether news of them is heard. */
export function OrdersSection() {
  const status = useStatus()
  const settings = useSettings()
  const { muted } = useNews()
  const [err, setErr] = useState<string | null>(null)
  const connected = status?.server?.state === 'connected'
  const locked = !!status?.readOnlyLocked
  const setReadOnly = (readOnly: boolean) => {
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
  }
  return (
    <>
      <Field
        name="Orders"
        hint={
          !connected
            ? 'Kept on the server: connect to change it.'
            : locked
              ? 'Locked: the server’s config or start options set it to read-only. It can only be turned off there.'
              : 'Holds for every device paired with this server, and for agents.'
        }
      >
        <label className="check">
          <input type="checkbox" name="read-only" checked={!!settings?.readOnly} disabled={!connected || locked} onChange={(e) => setReadOnly(e.target.checked)} />
          Read-only mode: review orders, never send, change or cancel
        </label>
      </Field>
      {err && (
        <p className="error-box" role="alert">
          {err}
        </p>
      )}
      <Field name="Sound">
        <label className="check">
          <input type="checkbox" name="news-sound" checked={!muted} onChange={(e) => tasty.muteNews(!e.target.checked)} />
          Play a sound for order news and reached alerts
        </label>
      </Field>
    </>
  )
}

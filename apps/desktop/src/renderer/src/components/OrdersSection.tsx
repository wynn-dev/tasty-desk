import { tasty } from '../api'
import { change } from '../settingsScreen'
import { useNews, useSettings, useStatus } from '../store/app'
import { Box } from '../store/box'
import { Field } from './SettingsParts'

/** Read-only on its way to the server: on or off. It is not so until the server says it is. */
const turning = new Box<boolean | null>(null)

function setReadOnly(readOnly: boolean) {
  if (turning.get() !== null) return
  turning.set(readOnly)
  void change('Read-only mode', () => tasty.updateSettings({ readOnly }))
    .catch(() => {})
    .finally(() => turning.set(null))
}

/** What holds for orders and alerts as a whole: whether any order may be sent, and whether news of them is heard. */
export function OrdersSection() {
  const status = useStatus()
  const settings = useSettings()
  const { muted } = useNews()
  const asked = turning.use()
  const connected = status?.server?.state === 'connected'
  const locked = !!status?.readOnlyLocked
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
          <input type="checkbox" name="read-only" checked={!!settings?.readOnly} disabled={!connected || locked} aria-disabled={asked !== null || undefined} onChange={(e) => setReadOnly(e.target.checked)} />
          Read-only mode: review orders, never send, change or cancel
        </label>
        {asked !== null && (
          <span className="muted" role="status">
            {asked ? 'Turning on…' : 'Turning off…'}
          </span>
        )}
      </Field>
      <Field name="Sound">
        <label className="check">
          <input type="checkbox" name="news-sound" checked={!muted} onChange={(e) => tasty.muteNews(!e.target.checked)} />
          Play a sound for order news and reached alerts
        </label>
      </Field>
    </>
  )
}

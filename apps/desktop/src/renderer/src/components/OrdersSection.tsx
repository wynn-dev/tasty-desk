import { tasty } from '../api'
import { change } from '../settingsScreen'
import { useAlerts, useNews, useSettings, useStatus } from '../store/app'
import { Box } from '../store/box'
import { showAlerts } from './Alerts'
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

/** What holds for orders and alerts as a whole: whether any order may be sent, the way to the price alerts, and whether news of them is heard. */
export function OrdersSection() {
  const status = useStatus()
  const settings = useSettings()
  const { muted } = useNews()
  const waiting = useAlerts().alerts.filter((a) => !a.reached).length
  const asked = turning.use()
  const connected = status?.server?.state === 'connected'
  const locked = !!status?.readOnlyLocked
  return (
    <>
      <Field
        name="Orders"
        hint={
          !connected
            ? 'Unknown while not connected: this is kept on the server.'
            : locked
              ? 'Locked: the server’s config or start options set it to read-only. It can only be turned off there.'
              : 'Holds for every device paired with this server, and for agents.'
        }
      >
        <label className="check">
          <input type="checkbox" name="read-only" ref={(el) => void (el && (el.indeterminate = !connected))} checked={connected && !!settings?.readOnly} disabled={!connected || locked} aria-disabled={asked !== null || undefined} onChange={(e) => setReadOnly(e.target.checked)} />
          Read-only mode: review orders, never send, change or cancel
        </label>
        {asked !== null && (
          <span className="muted" role="status">
            {asked ? 'Turning on…' : 'Turning off…'}
          </span>
        )}
      </Field>
      <Field name="Price alerts">
        <span>{waiting ? `${waiting} waiting` : 'None waiting'}</span>
        <button className="small" onClick={showAlerts}>
          Show price alerts
        </button>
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

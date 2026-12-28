import type { LockSettings } from '@shared/desktop'
import { tasty } from '../api'
import { change } from '../settingsScreen'
import { useLock } from '../store/app'
import { Field } from './SettingsParts'

const IDLE_CHOICES = [1, 2, 5, 10, 15, 30, 60, 0]

/** App lock preferences for this Mac (kept here, not on the server). */
export function LockSection() {
  const lock = useLock()
  if (!lock) return null
  const s = lock.settings
  // Weakening it takes Touch ID. What is shown is what is in force: the main process tells every window when that changes.
  const set = (patch: Partial<LockSettings>) => void change('App lock', () => tasty.updateLock(patch)).catch(() => {})
  const method = lock.touchId ? 'Touch ID' : 'your Mac password'
  const Method = lock.touchId ? 'Touch ID' : 'Your Mac password'
  return (
    <>
      <Field name="App lock">
        <label className="check">
          <input type="checkbox" name="lock-enabled" checked={s.enabled} onChange={(e) => set({ enabled: e.target.checked })} />
          Lock with {method} at launch, on sleep and when idle
        </label>
      </Field>
      <Field name="Lock after" htmlFor="lock-idle">
        <select id="lock-idle" name="lock-idle" value={s.idleMinutes} disabled={!s.enabled} onChange={(e) => set({ idleMinutes: Number(e.target.value) })}>
          {IDLE_CHOICES.map((m) => (
            <option key={m} value={m}>
              {m === 0 ? 'never (sleep and screen lock only)' : `${m} min without activity`}
            </option>
          ))}
        </select>
      </Field>
      <Field name="Orders" htmlFor="lock-orders">
        <select id="lock-orders" name="lock-orders" value={s.orderAuth} onChange={(e) => set({ orderAuth: e.target.value as LockSettings['orderAuth'] })}>
          <option value="every">{Method} for every send, change and cancel</option>
          <option value="unlock">{Method} once per unlock</option>
        </select>
      </Field>
      <p className="set-hint set-after">Any choice that protects less has to be confirmed with {method}.</p>
    </>
  )
}

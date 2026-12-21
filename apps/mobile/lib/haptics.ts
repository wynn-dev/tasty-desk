// Haptics, honoring the setting. Calls are synchronous and cheap; web is a no-op.
import { One } from 'one'
import { settings } from './state'

const on = () => settings.get().haptics
export const haptic = {
  select() {
    if (on()) try { One.Haptics.selection() } catch { /* not available */ }
  },
  tap(style: 'light' | 'medium' | 'heavy' | 'rigid' | 'soft' = 'light') {
    if (on()) try { One.Haptics.impact(style) } catch { /* not available */ }
  },
  success() {
    if (on()) try { One.Haptics.notification('success') } catch { /* not available */ }
  },
  warn() {
    if (on()) try { One.Haptics.notification('warning') } catch { /* not available */ }
  },
  error() {
    if (on()) try { One.Haptics.notification('error') } catch { /* not available */ }
  }
}

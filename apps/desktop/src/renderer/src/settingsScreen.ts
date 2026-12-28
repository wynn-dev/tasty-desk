import type { SettingsSection } from '@shared/desk'
import { cleanError } from './components/common'
import { covered, leaveTicket } from './deskKeys'
import { lockBox } from './store/app'
import { Box } from './store/box'

/** The Settings screen of this window: null while it is closed. A new object each time it is asked for, so that it takes the focus. */
export const settingsScreen = new Box<{ section: SettingsSection; asked: boolean } | null>(null)

/** Changes that were refused, by what they were of: seen in whichever section is open by then, until the next change or Settings closes. */
export const refusals = new Box<Record<string, string>>({})

export async function change<T>(what: string, send: () => Promise<T>): Promise<T> {
  refusals.set({})
  try {
    return await send()
  } catch (e) {
    refusals.set({ ...refusals.get(), [what]: cleanError(e) })
    throw e
  }
}

/** Out of the ticket first: closed again, Settings gives the keys back to where they were, and ⌘↵ sends there. */
export function showSettings(section: SettingsSection) {
  leaveTicket()
  settingsScreen.set({ section, asked: true })
}

/** Open Settings, or turn to a section of it. Nothing happens while the app is locked or another dialog waits for its answer. */
export function openSettings(section?: SettingsSection) {
  const at = settingsScreen.get()
  if (lockBox.get()?.locked || (at ? !section : covered())) return
  showSettings(section ?? 'look')
}

export function closeSettings() {
  refusals.set({})
  settingsScreen.set(null)
}

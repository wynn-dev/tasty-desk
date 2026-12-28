import type { SettingsSection } from '@shared/desk'
import { covered } from './deskKeys'
import { lockBox } from './store/app'
import { Box } from './store/box'

/** The Settings screen of this window: null while it is closed. A new object each time it is asked for, so that it takes the focus. */
export const settingsScreen = new Box<{ section: SettingsSection; asked: boolean } | null>(null)

/** Open Settings, or turn to a section of it. Nothing happens while the app is locked or another dialog waits for its answer. */
export function openSettings(section?: SettingsSection) {
  const at = settingsScreen.get()
  if (lockBox.get()?.locked || (at ? !section : covered())) return
  settingsScreen.set({ section: section ?? 'look', asked: true })
}

export const closeSettings = () => settingsScreen.set(null)

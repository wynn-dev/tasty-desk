import type { LockWindow as Native } from '../native/DeskKeys/LockWindow.d.swift'
// Non-iOS stand-in (web, headless tests): the cover in app/Overlays.tsx is all there is.
export const LockWindow: typeof Native | null = null

import type { Assistive as Native } from '../native/DeskKeys/Assistive.d.swift'
// Non-iOS stand-in (web, headless tests).
export const Assistive: typeof Native | null = null

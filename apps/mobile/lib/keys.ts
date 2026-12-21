import type { DeskKeys as NativeKeys } from '../native/DeskKeys/DeskKeys.d.swift'
// Non-iOS stand-in (web, headless tests): no hardware keys.
export const DeskKeys: typeof NativeKeys | null = null

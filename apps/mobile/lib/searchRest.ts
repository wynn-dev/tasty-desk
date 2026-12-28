import type { SearchRest as Native } from '../native/DeskKeys/SearchRest.d.swift'
// Non-iOS stand-in (web, headless tests).
export const SearchRest: typeof Native | null = null

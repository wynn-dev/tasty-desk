/** How the app looks. Colours, type and row heights of each are tokens in renderer/src/looks.css. */
export const LOOKS = [
  { id: 'graphite', name: 'Graphite', ground: '#0a0a0a', light: false },
  { id: 'workstation', name: 'Workstation', ground: '#55585c', light: false },
  { id: 'terminal', name: 'Terminal', ground: '#000000', light: false },
  { id: 'daylight', name: 'Daylight', ground: '#d5d9de', light: true }
] as const

export type Look = (typeof LOOKS)[number]['id']

/** A stored or passed name as a look; the first one for anything unknown. */
export const asLook = (v: unknown): Look => LOOKS.find((l) => l.id === v)?.id ?? 'graphite'
export const lookOf = (id: Look) => LOOKS.find((l) => l.id === id)!

/** The argument a window is opened with, so that its first paint already has the look. */
export const LOOK_ARG = '--look='

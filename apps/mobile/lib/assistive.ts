// Whether VoiceOver or Switch Control is on (native/DeskKeys/Assistive.swift).
import { Assistive } from './assistiveNative'
import type { GridRenderer } from './state'
import { createStore } from './store'

export const assistive = createStore(false)

Assistive?.onChange((on) => assistive.set(on))

/**
 * The renderer of the dense tables. A canvas is one picture to VoiceOver; the text rows have a
 * button for each bid and ask. `asked` is what a test asks for: the app has no setting.
 */
export const gridMode = (on: boolean, usual: 'text' | 'canvas', asked: GridRenderer = 'auto'): 'text' | 'canvas' => (asked !== 'auto' ? asked : on ? 'text' : usual)

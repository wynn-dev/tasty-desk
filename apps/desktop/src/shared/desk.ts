import type { PanelKind, PanelSeed } from './types'

type Side = 'left' | 'right' | 'above' | 'below'

/** Where a panel is on its desk: enough to put it back there after its group is gone. */
export interface PanelPlace {
  group: string
  index: number
  /** at which side of which group; without a group, at that side of the whole desk */
  beside?: { group?: string; side: Side }
  width?: number
  height?: number
}

/** A panel with its settings, and where it was. Never an order: a ticket starts anew. */
export interface PlacedPanel {
  id?: string
  seed: PanelSeed
  place?: PanelPlace
}

/** What the menu asks of the window in front. */
export type DeskCommand =
  | { do: 'closeTab' }
  | { do: 'go'; kind: PanelKind }
  | { do: 'quantity' }
  /** the keyboard goes to another window */
  | { do: 'leave' }
  | { do: 'shortcuts' }
  | { do: 'put'; panel: PlacedPanel }

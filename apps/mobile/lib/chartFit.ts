// What fits on the plot at its size, and beside a sheet over it.
import type { Insets, Rect } from './layout'
import { createStore } from './store'

/** Where the floating notices are in the window. A chart under them keeps its tags at the edge in view (`overPane`). */
export const noticesAt = createStore<Rect | null>(null)
/** What of that is over a pane, in the pane's own points. */
export const overPane = (r: Rect | null, pane: Rect | undefined) =>
  r && pane && r.x < pane.x + pane.width && r.x + r.width > pane.x && r.y < pane.y + pane.height && r.y + r.height > pane.y
    ? { x0: r.x - pane.x, x1: r.x + r.width - pane.x, y0: r.y - pane.y, y1: r.y + r.height - pane.y }
    : undefined

/** below this the plot stops being readable */
const PLOT = 200

/** The legend stays off a plot it would cover: only the crosshair shows it there. */
export const legendFits = (width: number, height: number) => height >= PLOT && width >= 260

/** Of the window's height: as low as it can be and still show what matters, for the chart above it goes on. */
const LOW = { most: 430, share: 0.52 }
/** How tall the indicators' sheet opens. */
export const lowSheet = (window: number) => Math.min(LOW.most, Math.round(window * LOW.share))

/** Under this there is no chart worth keeping clear of a sheet: it covers it, as one that fills the window does. */
const LEAST = 120
/** Where the prices end while a sheet covers `covers` of the window's height: above it. A pane that ends at none of the bars (`bottom` 0) is not at the window's foot, where sheets stand. */
export const overSheet = (clear: Insets, height: number, covers: number): Insets =>
  clear.bottom && covers > clear.bottom && height - clear.top - covers >= LEAST ? { ...clear, bottom: covers } : clear

/** From this on a safe area at the top spares a housing, and ends well below its clock. An iPad's status bar is lower, and its words fill it. */
const HOUSING = 40
/**
 * Where the legend begins, `top` being covered: below the window's edge or the
 * bars. With them away it may move up beside the housing, never into a status bar.
 */
export const legendTop = (top: number, full: boolean) => (!full ? top + 14 : !top ? 12 : top < HOUSING ? top + 4 : top - 4)

/** Two buttons of the navigation bar, from the right edge: they begin at 137 of the 18 Pro's points, and a little further in on wider phones. Then what each more takes. */
const BUTTONS = 146
const BUTTON = 50
/**
 * What of the right edge is under the navigation bar's buttons at the height of the legend, which begins at `top`: none
 * where the bar ends above it, or there is no bar over this chart.
 */
export const legendRoom = (top: number, header: number, bare: boolean, buttons = 2) => (!bare && top && header > top ? BUTTONS + (buttons - 2) * BUTTON : 0)

import { asLook, type Look } from '@shared/looks'
import { resetGridTheme } from './components/canvasGrid'
import { Box } from './store/box'

/** The look on the screen. The preload put it on the page before the first paint. */
export const lookBox = new Box<Look>('graphite')
export const useLook = () => lookBox.use()

/** Show a look. Style sheets follow the attribute; what is drawn by hand follows the box, and keeps all else it shows. */
export function showLook(look: Look) {
  if (look === lookBox.get()) return
  document.documentElement.dataset.look = look
  resetGridTheme()
  lookBox.set(look)
}

export const initLook = () => showLook(asLook(document.documentElement.dataset.look))

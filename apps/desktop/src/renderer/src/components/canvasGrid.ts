/**
 * Shared styling, DPR sizing, flash timer, and typography helpers for
 * high-frequency canvas-rendered market grids (Watchlist, OptionChain).
 */

export interface GridTheme {
  panel: string
  panel2: string
  line: string
  lineStrong: string
  rowBorder: string
  text: string
  textStrong: string
  muted: string
  accent: string
  up: string
  down: string
  upFlash: string
  downFlash: string
  itm: string
  hover: string
  selected: string
  font: string
  fontBold: string
  fontHead: string
  fontSub: string
}

const FONT_FAMILY = "-apple-system, BlinkMacSystemFont, 'SF Pro Text', 'Helvetica Neue', sans-serif"

let cachedTheme: GridTheme | null = null

export function getGridTheme(): GridTheme {
  if (cachedTheme) return cachedTheme
  const s = getComputedStyle(document.documentElement)
  const v = (name: string, fb: string) => s.getPropertyValue(name).trim() || fb
  cachedTheme = {
    panel: v('--panel', '#111111'),
    panel2: v('--panel-2', '#191919'),
    line: v('--line', '#262626'),
    lineStrong: v('--line-strong', '#3a3a3a'),
    rowBorder: '#181818',
    text: v('--text', '#e4e4e4'),
    textStrong: v('--text-strong', '#ffffff'),
    muted: v('--muted', '#8a8a8a'),
    accent: v('--accent', '#e0a336'),
    up: v('--up', '#26b67c'),
    down: v('--down', '#f0444f'),
    upFlash: v('--up-flash', 'rgba(38, 182, 124, 0.16)'),
    downFlash: v('--down-flash', 'rgba(240, 68, 79, 0.16)'),
    itm: v('--itm', 'rgba(255, 255, 255, 0.035)'),
    hover: v('--hover', 'rgba(255, 255, 255, 0.04)'),
    selected: v('--selected', '#1f1f1f'),
    font: `400 12px ${FONT_FAMILY}`,
    fontBold: `600 12px ${FONT_FAMILY}`,
    fontHead: `500 11px ${FONT_FAMILY}`,
    fontSub: `500 10px ${FONT_FAMILY}`
  }
  return cachedTheme
}

export const GRID_FLASH_MS = 260

/** Snap a 1px horizontal line to physical device pixels. */
export function snapH(y: number, dpr: number): number {
  return (Math.round(y * dpr) - 0.5) / dpr
}

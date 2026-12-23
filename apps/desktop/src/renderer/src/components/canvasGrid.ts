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

// Color row indices in the numeric glyph atlas
export const COLOR_TEXT = 0
export const COLOR_STRONG = 1
export const COLOR_UP = 2
export const COLOR_DOWN = 3
export const COLOR_MUTED = 4

const ATLAS_CHARS = '0123456789.,+-%KMB—'
const ASCII_LUT = new Int8Array(128).fill(-1)
for (let i = 0; i < ATLAS_CHARS.length; i++) {
  const code = ATLAS_CHARS.charCodeAt(i)
  if (code < 128) ASCII_LUT[code] = i
}
const EMDASH_IDX = ATLAS_CHARS.indexOf('—')

export interface NumericAtlas {
  readonly canvas: HTMLCanvasElement
  readonly dpr: number
  readonly cellCssW: number
  readonly cellCssH: number
  readonly cellPxW: number
  readonly cellPxH: number
  readonly padX: number
  readonly adv: Float64Array
  readonly halfH: number
}

const atlasCache = new Map<number, NumericAtlas>()
const atlasWarming = new Set<number>()

/**
 * Return the pre-rendered Retina glyph atlas if already built, or null while
 * deferring its creation until after first paint so startup is not delayed.
 */
export function tryGetNumericAtlas(dpr: number, theme: GridTheme): NumericAtlas | null {
  const hit = atlasCache.get(dpr)
  if (hit) return hit
  if (!atlasWarming.has(dpr)) {
    atlasWarming.add(dpr)
    setTimeout(() => {
      atlasWarming.delete(dpr)
      getNumericAtlas(dpr, theme)
    }, 80)
  }
  return null
}

/**
 * Pre-rendered Retina glyph atlas for numeric/tabular market cells.
 * Blitting glyphs via drawImage avoids CoreText/HarfBuzz shaping and Skia
 * glyph rasterization on every 50 ms quote tick.
 */
export function getNumericAtlas(dpr: number, theme: GridTheme): NumericAtlas {
  const hit = atlasCache.get(dpr)
  if (hit) return hit

  const colors = [theme.text, theme.textStrong, theme.up, theme.down, theme.muted]
  const padX = Math.round(2 * dpr) / dpr
  // Draw on the same pixel boundaries drawImage reads, even at fractional zoom.
  const cellPxW = Math.round(16 * dpr)
  const cellPxH = Math.round(18 * dpr)
  const cellCssW = cellPxW / dpr
  const cellCssH = cellPxH / dpr

  const canvas = document.createElement('canvas')
  canvas.width = ATLAS_CHARS.length * cellPxW
  canvas.height = colors.length * cellPxH
  // Apply tabular numerals on the offscreen canvas before measuring/drawing
  canvas.style.fontVariantNumeric = 'tabular-nums'
  canvas.style.fontFeatureSettings = "'tnum' 1, 'cv11' 1"

  const ctx = canvas.getContext('2d', { alpha: true })!
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.font = theme.font
  ctx.textBaseline = 'middle'
  ctx.textAlign = 'left'

  const adv = new Float64Array(ATLAS_CHARS.length)
  // Force tabular-num uniform advance for digits 0-9 (matches CSS font-feature-settings: 'tnum' 1)
  let digitAdv = 0
  for (let i = 0; i < 10; i++) {
    const w = ctx.measureText(ATLAS_CHARS[i]).width
    if (w > digitAdv) digitAdv = w
  }
  digitAdv = Math.ceil(digitAdv * dpr) / dpr
  for (let i = 0; i < ATLAS_CHARS.length; i++) {
    adv[i] = i < 10 ? digitAdv : Math.round(ctx.measureText(ATLAS_CHARS[i]).width * dpr) / dpr
  }

  for (let row = 0; row < colors.length; row++) {
    ctx.fillStyle = colors[row]
    const cy = row * cellCssH + cellCssH / 2
    for (let i = 0; i < ATLAS_CHARS.length; i++) {
      const ch = ATLAS_CHARS[i]
      const cx = i * cellCssW + padX
      // Center each digit within the uniform tabular advance width
      const extra = i < 10 ? (digitAdv - ctx.measureText(ch).width) / 2 : 0
      ctx.fillText(ch, cx + extra, cy)
    }
  }

  const atlas: NumericAtlas = {
    canvas,
    dpr,
    cellCssW,
    cellCssH,
    cellPxW,
    cellPxH,
    padX,
    adv,
    halfH: cellCssH / 2
  }
  atlasCache.set(dpr, atlas)
  return atlas
}

/** How wide `drawNumericRight` draws a text, or undefined where it leaves it to fillText. */
export function numericWidth(atlas: NumericAtlas, text: string): number | undefined {
  let width = 0
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    const gi = code < 128 ? ASCII_LUT[code] : code === 8212 ? EMDASH_IDX : -1
    if (gi < 0) return undefined
    width += atlas.adv[gi]
  }
  return width
}

/**
 * Draw a right-aligned numeric string from the pre-rendered Retina glyph atlas.
 * Returns false if the string contains any non-atlas character (caller falls back to fillText).
 */
export function drawNumericRight(
  ctx: CanvasRenderingContext2D,
  atlas: NumericAtlas,
  text: string,
  colorRow: number,
  rightX: number,
  midY: number
): boolean {
  const len = text.length
  const dpr = atlas.dpr
  // Validate all characters first (fast path)
  for (let i = 0; i < len; i++) {
    const code = text.charCodeAt(i)
    if (code < 128 ? ASCII_LUT[code] < 0 : code !== 8212) return false
  }
  const sy = colorRow * atlas.cellPxH
  const sw = atlas.cellPxW
  const sh = atlas.cellPxH
  const dw = atlas.cellCssW
  const dh = atlas.cellCssH
  const padX = atlas.padX
  const adv = atlas.adv
  const dy = Math.round((midY - atlas.halfH) * dpr) / dpr
  let x = Math.round(rightX * dpr) / dpr
  const src = atlas.canvas
  for (let i = len - 1; i >= 0; i--) {
    const code = text.charCodeAt(i)
    const gi = code < 128 ? ASCII_LUT[code] : EMDASH_IDX
    x -= adv[gi]
    ctx.drawImage(src, gi * sw, sy, sw, sh, x - padX, dy, dw, dh)
  }
  return true
}

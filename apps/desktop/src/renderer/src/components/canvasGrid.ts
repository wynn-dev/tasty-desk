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
  /** what is selected in the volatility views */
  pick: string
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
  fontTape: string
  /** heights and side padding in px: what is drawn and what is clicked both come from these */
  row: number
  head: number
  tapeRow: number
  chainSide: number
  chainHead: number
  padX: number
  /** right padding of a last column, clear of the scroll bar */
  padEdge: number
  headBg: string
  headInk: string
  headLine: string
  /** column names as "BID", else as "Bid" */
  caps: boolean
  /** column names over the middle of their column, not over its numbers */
  headCenter: boolean
  // Grounds of cells and lines between them; '' where a look has none.
  zebra: string
  colLine: string
  symBg: string
  symInk: string
  bidBg: string
  askBg: string
  upCell: string
  downCell: string
  /** text on `upCell`, `downCell` and, with `flashInk`, on a flash */
  cellInk: string
  flashInk: boolean
  ivInk: string
  oiBar: string
  strikeBg: string
  strikeHead: string
  strikeInk: string
  strikeAtm: string
  /** ground and ink of buying and selling, wherever that is not "up" and "down" */
  buy: string
  sell: string
  legTint: number
  /** under a position or an order beside a strike, and how much of its colour a position's ground has */
  markBg: string
  markTint: number
  band1: string
  band2: string
  level: string
  levelBg: string
  levelInk: string
  tagInk: string
}

let cachedTheme: GridTheme | null = null

/** The theme of the look that is on, or of the one `of` is shown in. */
export function readGridTheme(of: Element): GridTheme {
  const s = getComputedStyle(of)
  const v = (name: string) => s.getPropertyValue(name).trim()
  const n = (name: string) => parseFloat(v(name))
  const or = (name: string) => (v(name) === 'transparent' ? '' : v(name))
  const family = v('--grid-family')
  return {
    panel: v('--panel'),
    panel2: v('--panel-2'),
    line: v('--line'),
    lineStrong: v('--line-strong'),
    rowBorder: v('--row-line'),
    text: v('--text'),
    textStrong: v('--text-strong'),
    muted: v('--muted'),
    accent: v('--accent'),
    pick: v('--pick'),
    up: v('--up'),
    down: v('--down'),
    upFlash: v('--up-flash'),
    downFlash: v('--down-flash'),
    itm: v('--itm'),
    hover: v('--hover'),
    selected: v('--selected'),
    font: `${v('--grid-weight')} ${v('--grid-size')} ${family}`,
    fontBold: `${v('--grid-bold')} ${v('--grid-size')} ${family}`,
    fontHead: `${v('--grid-head-weight')} ${v('--grid-head-size')} ${family}`,
    fontSub: `${v('--grid-head-weight')} ${v('--grid-sub-size')} ${family}`,
    fontTape: `400 ${v('--tape-size')} ${v('--tape-family')}`,
    row: n('--grid-row'),
    head: n('--grid-head'),
    tapeRow: n('--tape-row'),
    chainSide: n('--chain-side'),
    chainHead: n('--chain-head'),
    padX: n('--grid-pad'),
    padEdge: n('--grid-edge'),
    headBg: v('--head-bg'),
    headInk: v('--head-ink'),
    headLine: v('--head-line'),
    caps: v('--caps') === 'uppercase',
    headCenter: v('--head-align') === 'center',
    zebra: or('--zebra'),
    colLine: or('--col-line'),
    symBg: or('--sym-bg'),
    symInk: v('--sym-ink'),
    bidBg: or('--bid-bg'),
    askBg: or('--ask-bg'),
    upCell: or('--up-cell'),
    downCell: or('--down-cell'),
    cellInk: v('--cell-ink'),
    flashInk: v('--flash-ink') === 'cell',
    ivInk: v('--iv-ink'),
    oiBar: v('--oi-bar'),
    strikeBg: v('--strike-bg'),
    strikeHead: v('--strike-head'),
    strikeInk: v('--strike-ink'),
    strikeAtm: v('--strike-atm'),
    buy: v('--buy-ink'),
    sell: v('--sell-ink'),
    legTint: n('--leg-tint'),
    markBg: or('--mark-bg'),
    markTint: n('--mark-tint'),
    band1: v('--band-1'),
    band2: v('--band-2'),
    level: v('--level'),
    levelBg: v('--level-bg'),
    levelInk: v('--level-ink'),
    tagInk: v('--tag-ink')
  }
}

export const getGridTheme = (): GridTheme => (cachedTheme ??= readGridTheme(document.documentElement))

/** The look changed: colours, sizes and the drawn sheets of digits are of the old one. */
export function resetGridTheme() {
  cachedTheme = null
  atlasCache.clear()
}

const ACRONYM = /^(OI|IV|ITM|P\/L)/
/** A column's name as the look writes it. */
export const headText = (theme: GridTheme, label: string) => (theme.caps || ACRONYM.test(label) ? label : label.charAt(0) + label.slice(1).toLowerCase().replace(/ et$/, ' ET'))

export const GRID_FLASH_MS = 260

/** A canvas of `clientHeight` can be taller than its box by less than a pixel, as that rounds up too. Cut off what stands over, or the box scrolls by it. */
export function clipToBox(box: HTMLElement, canvas: HTMLElement): void {
  const { height } = box.getBoundingClientRect()
  Object.assign(canvas.parentElement!.style, { height: `${height}px`, marginBottom: `${-height}px`, overflowY: 'clip' })
}

/**
 * Calls back when the window comes to a screen with more or fewer pixels to the point. Nothing on the page changes
 * size then, so no ResizeObserver tells a canvas that it is too coarse now.
 */
export function onDensity(act: () => void): () => void {
  let query: MediaQueryList
  const watch = () => {
    query = matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`)
    query.addEventListener('change', change, { once: true })
  }
  const change = () => {
    watch()
    act()
  }
  watch()
  return () => query.removeEventListener('change', change)
}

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
export const COLOR_CELL = 5
export const COLOR_IV = 6
/** The inks of those rows, for text the sheet has no glyphs for. */
export const atlasInks = (t: GridTheme) => [t.text, t.textStrong, t.up, t.down, t.muted, t.cellInk, t.ivInk]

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
      if (theme === cachedTheme) getNumericAtlas(dpr, theme)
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

  const colors = atlasInks(theme)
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

// Text for canvas grids: Skia paragraphs cached by (text, color, size, weight)
// in a bounded LRU and disposed on eviction. Prices repeat a lot as bids and
// asks oscillate, so most frames draw from the cache without shaping text.
import * as UI from 'one/ui'
import type { ComponentProps } from 'react'

type Ctx = Parameters<ComponentProps<typeof UI.Canvas>['draw']>[0]
type Paragraph = ReturnType<ReturnType<typeof UI.Drawing.ParagraphBuilder.Make>['build']>
type Paint = ReturnType<typeof UI.Drawing.Paint>

export interface GridPalette {
  panel: string
  panel2: string
  line: string
  text: string
  strong: string
  muted: string
  faint: string
  accent: string
  accentDim: string
  up: string
  down: string
  upFlash: string
  downFlash: string
  itm: string
  stale: string
}

export const DARK: GridPalette = {
  panel: '#121212',
  panel2: '#1a1a1a',
  line: '#262626',
  text: '#e6e6e6',
  strong: '#ffffff',
  muted: '#8c8c8c',
  faint: '#5a5a5a',
  accent: '#e0a336',
  accentDim: 'rgba(224,163,54,0.14)',
  up: '#26b67c',
  down: '#f0444f',
  upFlash: 'rgba(38,182,124,0.15)',
  downFlash: 'rgba(240,68,79,0.15)',
  itm: 'rgba(255,255,255,0.035)',
  stale: '#6f6f6f'
}

export const LIGHT: GridPalette = {
  panel: '#ffffff',
  panel2: '#f6f6f4',
  line: '#e2e2df',
  text: '#1c1c1c',
  strong: '#000000',
  muted: '#6b6b6b',
  faint: '#a0a0a0',
  accent: '#b97c12',
  accentDim: 'rgba(185,124,18,0.12)',
  up: '#12865a',
  down: '#d02c38',
  upFlash: 'rgba(18,134,90,0.16)',
  downFlash: 'rgba(208,44,56,0.16)',
  itm: 'rgba(0,0,0,0.035)',
  stale: '#9a9a9a'
}

const colorOf = (c: string) => color(c)
const FONTS = ['SF Pro Text', 'Helvetica Neue', 'Helvetica', 'sans-serif']
const MAX = 1500

const colors = new Map<string, ReturnType<typeof UI.Drawing.Color>>()
/** Parsed Skia colors, cached: parsing a CSS color string on every draw call is measurable. */
export function color(c: string) {
  let v = colors.get(c)
  if (!v) colors.set(c, (v = UI.Drawing.Color(c)))
  return v
}

class TextCache {
  private paras = new Map<string, { p: Paragraph; w: number; h: number }>()
  private paint: Paint | null = null
  stats = { hits: 0, misses: 0 }

  fillPaint(): Paint {
    if (!this.paint) {
      this.paint = UI.Drawing.Paint()
      this.paint.setAntiAlias(true)
    }
    return this.paint
  }

  private get(text: string, color: string, size: number, weight: number) {
    const key = `${color}|${size}|${weight}|${text}`
    let e = this.paras.get(key)
    if (e) {
      this.stats.hits++
      // LRU: move to the end
      this.paras.delete(key)
      this.paras.set(key, e)
      return e
    }
    this.stats.misses++
    const b = UI.Drawing.ParagraphBuilder.Make({
      textStyle: { color: colorOf(color), fontFamilies: FONTS, fontSize: size, fontStyle: { weight: weight as 500 } },
      maxLines: 1
    })
    b.addText(text)
    const p = b.build()
    b.dispose()
    p.layout(10_000)
    e = { p, w: p.getMaxIntrinsicWidth(), h: p.getHeight() }
    if (this.paras.size >= MAX) {
      const oldest = this.paras.keys().next().value as string
      this.paras.get(oldest)?.p.dispose()
      this.paras.delete(oldest)
    }
    this.paras.set(key, e)
    return e
  }

  /** Draw `text` in the cell box, vertically centred, aligned, clipped by width. */
  draw(ctx: Ctx, text: string, color: string, size: number, weight: number, x: number, w: number, y: number, h: number, align: 'left' | 'right' | 'center') {
    if (!text) return
    const e = this.get(text, color, size, weight)
    const tx = align === 'left' ? x : align === 'right' ? x + w - e.w : x + (w - e.w) / 2
    e.p.paint(ctx, Math.max(x - 4, tx), y + (h - e.h) / 2)
  }

  measure(text: string, size: number, weight: number) {
    return this.get(text, '#000', size, weight).w
  }
}

export const textCache = new TextCache()

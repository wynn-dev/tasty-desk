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
  buy: string
  sell: string
  stale: string
}

/** the amber behind words, and the words on it: the same by day and by night */
export const ACCENT = { fill: '#e8a93a', ink: '#120d02' }

export const DARK: GridPalette = {
  panel: '#0b0b0c',
  panel2: '#161617',
  line: '#1c1c1e',
  text: '#f2f2f2',
  strong: '#f2f2f2',
  muted: '#9a9a9e',
  faint: '#66666b',
  accent: '#e8a93a',
  accentDim: 'rgba(232,169,58,0.13)',
  up: '#26b67c',
  down: '#f0444f',
  upFlash: 'rgba(38,182,124,0.15)',
  downFlash: 'rgba(240,68,79,0.15)',
  itm: 'rgba(255,255,255,0.04)',
  buy: '#147a50',
  sell: '#c23541',
  stale: '#7c7c80'
}

export const LIGHT: GridPalette = {
  panel: '#ffffff',
  panel2: '#f2f2f1',
  line: '#ececea',
  text: '#111111',
  strong: '#111111',
  muted: '#66666a',
  faint: '#9a9a9e',
  accent: '#8f5e07',
  accentDim: 'rgba(232,169,58,0.2)',
  up: '#0f7f54',
  down: '#cc2834',
  upFlash: 'rgba(15,127,84,0.16)',
  downFlash: 'rgba(204,40,52,0.16)',
  itm: 'rgba(0,0,0,0.04)',
  buy: '#147a50',
  sell: '#c23541',
  stale: '#88888c'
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

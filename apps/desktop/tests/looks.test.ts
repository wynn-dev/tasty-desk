import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { headText, type GridTheme } from '../src/renderer/src/components/canvasGrid'
import { chartThemes } from '../src/renderer/src/panels/chart/chartThemes'
import { asLook, LOOKS, type Look } from '../src/shared/looks'

type Rgba = [number, number, number, number]

const css = (file: string) => readFileSync(new URL(`../src/renderer/src/${file}`, import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
/** The tokens set in the first block with this selector. */
function tokens(sheet: string, selector: string): Record<string, string> {
  const from = sheet.indexOf(`${selector} {`)
  expect(from, selector).toBeGreaterThanOrEqual(0)
  return Object.fromEntries([...sheet.slice(from, sheet.indexOf('}', from)).matchAll(/(--[\w-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]))
}
const base = tokens(css('styles.css'), '[data-look]')
const looks = Object.fromEntries(LOOKS.map((l) => [l.id, l.id === 'graphite' ? base : { ...base, ...tokens(css('looks.css'), `[data-look='${l.id}']`) }])) as Record<Look, Record<string, string>>

function rgba(v: string): Rgba {
  if (v === 'transparent') return [0, 0, 0, 0]
  const fn = v.match(/^rgba?\(([^)]+)\)$/)?.[1].split(',').map(Number)
  if (fn) return [fn[0], fn[1], fn[2], fn[3] ?? 1]
  const hex = v.match(/^#([0-9a-f]{3,8})$/i)?.[1]
  if (!hex) throw new Error(`not a colour: ${v}`)
  const parts = (hex.length === 3 ? [...hex].map((c) => c + c) : hex.match(/../g)!).map((h) => parseInt(h, 16))
  return [parts[0], parts[1], parts[2], (parts[3] ?? 255) / 255]
}
const over = (top: Rgba, under: Rgba): Rgba => [0, 1, 2].map((i) => top[i] * top[3] + under[i] * (1 - top[3])).concat(1) as Rgba
const light = (c: Rgba) => {
  const [r, g, b] = c.slice(0, 3).map((v) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4))
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}
function contrast(ink: string, ground: string, under: string) {
  const bg = over(rgba(ground), rgba(under))
  const [a, b] = [light(over(rgba(ink), bg)), light(bg)].sort((x, y) => y - x)
  return (a + 0.05) / (b + 0.05)
}

/** ink on ground, by token; a see-through ground lies on the panel */
const PAIRS = [
  ...['text', 'text-strong', 'muted', 'up', 'down', 'buy-ink', 'sell-ink', 'iv-ink'].map((ink) => [ink, 'panel']),
  ...['text', 'text-strong', 'up', 'down'].flatMap((ink) => ['selected', 'zebra', 'itm', 'hover'].map((ground) => [ink, ground])),
  ['head-ink', 'head-bg'],
  ['sym-ink', 'sym-bg'],
  ...['bid-bg', 'ask-bg', 'up-flash', 'down-flash', 'up-cell', 'down-cell'].map((ground) => ['cell-ink', ground]),
  ['strike-ink', 'strike-bg'],
  ['strike-atm', 'strike-bg'],
  ['level-ink', 'level-bg'],
  ['live-ink', 'live'],
  ['buy-on', 'buy'],
  ['sell-on', 'sell'],
  ['cta-ink', 'cta'],
  ['bad-text', 'bad-bg'],
  ['ok-text', 'ok-bg'],
  ['warn-text', 'warn-bg'],
  ['result-warn', 'result-warn-bg'],
  ['alarm-text', 'alarm'],
  ['field-ink', 'field'],
  ['off-ink', 'off']
]

describe('looks', () => {
  it('falls back to Graphite for a look it does not know', () => {
    for (const l of LOOKS) expect(asLook(l.id)).toBe(l.id)
    for (const bad of [undefined, null, '', 'neon', 1]) expect(asLook(bad)).toBe('graphite')
  })

  it('the small white words on red are readable in Graphite too', () => {
    for (const [ink, ground] of [['live-ink', 'live'], ['sell-on', 'sell']]) expect(contrast(base[`--${ink}`], base[`--${ground}`], base['--panel']), ground).toBeGreaterThanOrEqual(4.5)
    // the terms on the red Send button, with the opacity they are drawn at
    const terms = css('styles.css').match(/\.ticket-actions \.primary\.sell small \{[^}]*?opacity: ([\d.]+);/)?.[1] ?? '0.85'
    const [r, g, b] = rgba(base['--sell-on'])
    expect(contrast(`rgba(${r}, ${g}, ${b}, ${terms})`, base['--sell'], base['--panel']), 'terms').toBeGreaterThanOrEqual(4.5)
  })

  // Graphite is otherwise as it was before there was a choice, with some text under 4.5.
  for (const l of LOOKS.filter((l) => l.id !== 'graphite'))
    it(`${l.name}: text is readable on every ground it is written on`, () => {
      const t = looks[l.id]
      const low = PAIRS.map(([ink, ground]) => [ink, ground, contrast(t[`--${ink}`], t[`--${ground}`], t['--panel'])] as const).filter(([, , c]) => !(c >= 4.5))
      expect(low).toEqual([])
      // a position or an order beside a strike, on the ground ChainGrid gives it there
      const solid = t['--up-cell'] !== 'transparent'
      const marks: [string, string, number][] = solid
        ? [['cell-ink', 'up-cell', 1], ['cell-ink', 'down-cell', 1], ['tag-ink', 'muted', 1]]
        : ['up', 'down', 'muted'].map((ink) => [ink, ink, +t['--mark-tint']])
      for (const ink of ['buy-ink', 'sell-ink', 'muted']) marks.push([ink, 'mark-bg', 1])
      expect(rgba(t['--mark-bg'])[3], 'covers the strike').toBe(1)
      const lowMarks = marks.filter(([ink, ground, tint]) => {
        const [r, g, b] = rgba(t[`--${ground}`])
        return !(contrast(t[`--${ink}`], `rgba(${r}, ${g}, ${b}, ${tint})`, t['--mark-bg']) >= 4.5)
      })
      expect(lowMarks).toEqual([])
      const c = chartThemes[l.id]
      const lowChart = ([['text', 'background'], ['textStrong', 'background'], ['textFaint', 'background'], ['up', 'background'], ['down', 'background'], ['labelText', 'labelBackground']] as const)
        .map(([ink, ground]) => [ink, ground, contrast(c[ink], c[ground], c.background)] as const)
        .filter(([, , r]) => !(r >= 4.5))
      expect(lowChart).toEqual([])
    })

  it('buying never has the colour of selling', () => {
    for (const l of LOOKS)
      for (const part of ['', '-ink']) {
        const [buy, sell] = ['buy', 'sell'].map((s) => rgba(looks[l.id][`--${s}${part}`]))
        expect(Math.hypot(buy[0] - sell[0], buy[1] - sell[1], buy[2] - sell[2]), `${l.id}${part}`).toBeGreaterThan(120)
      }
  })

  it('writes column names in capitals or as words, and leaves abbreviations alone', () => {
    const names = ['SYMBOL', 'OI', 'IV%', 'P/L', 'TIME ET']
    const as = (caps: boolean) => names.map((n) => headText({ caps } as GridTheme, n))
    expect(as(true)).toEqual(names)
    expect(as(false)).toEqual(['Symbol', 'OI', 'IV%', 'P/L', 'Time ET'])
  })
})

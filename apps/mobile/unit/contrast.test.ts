// Send's words stay readable on their colour (WCAG 4.5:1 for small type).
import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'

const css = readFileSync(new URL('../app/theme.css', import.meta.url), 'utf8')
const all = (name: string) => [...css.matchAll(new RegExp(`--${name}: (#[0-9a-f]{6});`, 'g'))].map((m) => m[1])
const light = (hex: string) =>
  [1, 3, 5]
    .map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
    .reduce((sum, c, i) => sum + c * [0.2126, 0.7152, 0.0722][i], 0)
const contrast = (a: string, b: string) => (Math.max(light(a), light(b)) + 0.05) / (Math.min(light(a), light(b)) + 0.05)

it('white on the buy and sell buttons, and the ink on amber, reach 4.5:1 in both themes', () => {
  expect(all('buy').length).toBeGreaterThan(0)
  for (const c of [...all('buy'), ...all('sell')]) expect(contrast('#ffffff', c), c).toBeGreaterThanOrEqual(4.5)
  expect(all('accent-fill').length).toBeGreaterThan(0)
  for (const c of all('accent-fill')) for (const ink of all('accent-ink')) expect(contrast(ink, c), c).toBeGreaterThanOrEqual(4.5)
  // and amber words on the ground of either
  const grounds = all('bg')
  expect(all('accent')).toHaveLength(grounds.length)
  all('accent').forEach((c, i) => expect(contrast(grounds[i], c), c).toBeGreaterThanOrEqual(4.5))
})

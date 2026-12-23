import { afterEach, expect, test, vi } from 'vitest'
import { drawNumericRight, getNumericAtlas, type GridTheme } from '../src/renderer/src/components/canvasGrid'

afterEach(() => vi.unstubAllGlobals())

for (const scale of [1, 2]) {
  for (let step = -5; step <= 4; step++) {
    test(`numeric glyphs line up with their source rectangles at ${scale}×, zoom ${step}`, () => {
      const dpr = scale * 1.2 ** (step / 2)
      const fillText = vi.fn<(text: string, x: number, y: number) => void>()
      const ctx = { setTransform: vi.fn(), measureText: () => ({ width: 7 }), fillText }
      vi.stubGlobal('document', { createElement: () => ({ style: {}, getContext: () => ctx }) })
      const atlas = getNumericAtlas(dpr, {} as GridTheme)
      const drawImage = vi.fn()
      const target = { drawImage } as unknown as CanvasRenderingContext2D
      expect(fillText).toHaveBeenCalledTimes(5 * atlas.adv.length)
      for (const [index, [char, x, y]] of fillText.mock.calls.entries()) {
        const row = Math.floor(index / atlas.adv.length)
        drawNumericRight(target, atlas, char, row, 100, 50)
        const [, sx, sy, sw, sh, dx, , dw, dh] = drawImage.mock.lastCall!
        const centering = /[0-9]/.test(char) ? (atlas.adv[0] - 7) / 2 : 0
        expect((x - atlas.padX - centering) * dpr).toBeCloseTo(sx)
        expect(y * dpr).toBeCloseTo(sy + sh / 2)
        expect(dx * dpr).toBeCloseTo(Math.round(dx * dpr))
        expect(dw * dpr).toBeCloseTo(sw)
        expect(dh * dpr).toBeCloseTo(sh)
        expect(atlas.halfH * dpr).toBeCloseTo(sh / 2)
      }
    })
  }
}

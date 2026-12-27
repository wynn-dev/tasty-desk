import { expect, it } from 'vitest'
import { BAR_TEXT, barFit } from '../lib/barFit'
import { ems } from '../lib/gridFit'

/** What the interval and Trade leave of the bar on the folded Duo. */
const FOLDED = 132
const spy = { name: 'SPY', price: '679.01 +00.00%', tag: 'SIM' }
const put = { name: 'NVDA 01/15/27 180P', price: '7.20 +00.00%', tag: 'SIM' }

it('writes a short symbol at full size, with the tag beside it', () => {
  expect(barFit({ ...spy, room: FOLDED, text: 1 })).toMatchObject({ ...{ name: BAR_TEXT.name, price: BAR_TEXT.price }, up: true })
})

it('keeps a contract and the tag whole at every text size, the contract still legible', () => {
  for (const text of [0.85, 1, 1.15, 1.3])
    for (const room of [FOLDED, 160, 220, 500])
      for (const what of [spy, put, { ...put, tag: 'SANDBOX' }]) {
        const fit = barFit({ ...what, room, text })
        expect(fit.width, `${what.name} at ${text} in ${room}`).toBeLessThanOrEqual(room)
        expect(fit.name).toBeGreaterThanOrEqual(10.5)
      }
  expect(barFit({ ...put, room: FOLDED, text: 1.3 }).up).toBe(false)
  expect(barFit({ ...put, room: 500, text: 1 })).toMatchObject({ name: BAR_TEXT.name, up: true })
})

it('leaves no room for a tag there is none of', () => {
  const fit = barFit({ ...put, tag: undefined, room: 500, text: 1 })
  expect(fit.width).toBe(Math.ceil(ems(put.name) * BAR_TEXT.name))
})

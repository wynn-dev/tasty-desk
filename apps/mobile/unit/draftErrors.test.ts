import type { Instrument } from '@tasty-desk/core/types'
import { expect, it, vi } from 'vitest'
import { mistakesIn } from '../lib/draftErrors'
import { emptyDraft, type TicketDraft } from '../lib/ticket'

vi.mock('one', () => ({ One: { AppState: { current: () => 'active' } } }))
vi.mock('../lib/persist', () => ({ readJson: () => undefined, writeJson() {}, stored: (k: string) => k }))
vi.mock('../lib/quotes', () => ({ getQuote: () => undefined, isFresh: () => false }))
vi.mock('../lib/device', () => ({}))
vi.mock('../lib/conn', () => ({ conn: { get: () => ({}), subscribe: () => () => {} }, onServer() {}, getClient: () => undefined, signingClient: () => undefined }))

const NVDA = { symbol: 'NVDA', streamerSymbol: 'NVDA', instrumentType: 'Equity' } as Instrument
const draft = (x: Partial<TicketDraft>, side: 'buy' | 'sell' = 'buy'): TicketDraft => ({ ...emptyDraft(), legs: [{ instrument: NVDA, side, ratio: 1 }], limit: 100, ...x })

it.each([
  ['nothing wrong', draft({ bracket: { takeProfit: 110, stopLoss: 90 } }), {}],
  ['exits the wrong way round for a buy', draft({ bracket: { takeProfit: 90, stopLoss: 110 } }), { takeProfit: 'Below entry', stopLoss: 'Above entry' }],
  ['the same exits are right for a sale', draft({ bracket: { takeProfit: 90, stopLoss: 110 } }, 'sell'), {}],
  ['and those of a buy are wrong for it', draft({ bracket: { takeProfit: 110, stopLoss: 90 } }, 'sell'), { takeProfit: 'Above entry', stopLoss: 'Below entry' }],
  ['an exit at the entry', draft({ bracket: { stopLoss: 100 } }), { stopLoss: 'At the entry' }],
  ['a stop order opens at its trigger', draft({ orderType: 'Stop', limit: undefined, stop: 120, bracket: { takeProfit: 110 } }), { takeProfit: 'Below entry' }],
  ['a refused comma, the price step not known', draft({ limit: NaN, refused: { limit: '1,234' } }), { limit: '2 decimals for now' }],
  ['a refused comma, in steps of a cent', draft({ limit: NaN, refused: { limit: '1,234' }, legs: [{ instrument: { ...NVDA, tickSize: 0.01 }, side: 'buy', ratio: 1 }] }), { limit: 'Max 2 decimals' }],
  ['what is no price at all', draft({ limit: NaN, refused: { limit: '1.2.3' } }), { limit: 'Not a price' }],
  ['a price that is missing is for Review to ask for', draft({ limit: undefined, bracket: { stopLoss: 110 } }), {}],
  ['a market order has no prices', draft({ orderType: 'Market', limit: NaN }), {}]
])('%s', (_, d, found) => {
  expect(mistakesIn(d)).toEqual(found)
})

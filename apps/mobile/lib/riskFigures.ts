// What an order can lose and make, in words. The loss always comes first: where
// there is room for one figure, it is that one.
import { money, pnl, px } from './format'
import { ems } from './gridFit'

export type RiskFigure = { name: string; value: string; tone: 'up' | 'down' | '' }

/** null: without end. undefined: not known. */
const limit = (v?: number | null) => (v === null ? 'No limit' : v === undefined ? '–' : money(Math.abs(v), 0))

/** The most they lose, the most they make, and where they break even. */
export const riskFigures = (r?: { maxLoss?: number | null; maxProfit?: number | null; breakevens: readonly number[] } | null): RiskFigure[] => [
  { name: 'Most you lose', value: limit(r?.maxLoss), tone: 'down' },
  { name: 'Most you make', value: limit(r?.maxProfit), tone: 'up' },
  { name: 'Breakeven', value: r?.breakevens.map((b) => px(b)).join(' and ') || '–', tone: '' }
]

/** After those: how likely the legs gain, and what a day does to them. */
export const oddsFigures = (chance?: number, theta?: number): RiskFigure[] => [
  { name: 'Chance', value: chance === undefined ? '–' : `${Math.round(chance * 100)}%`, tone: '' },
  { name: 'Theta', value: theta === undefined ? '–' : pnl(theta, 0), tone: '' }
]

/** Points across a figure in the bar, with the space before it. */
export const figureWidth = ({ name, value }: RiskFigure): number => Math.max(ems(name) * 12, ems(value.replace(/\d/g, '0')) * 13.5) + 24

/** As many as fit, from the first: once one does not, none after it stands without it. */
export function figuresIn(room: number, figures: readonly RiskFigure[]): RiskFigure[] {
  let left = room
  const out = figures.findIndex((f) => (left -= figureWidth(f)) < 0)
  return out < 0 ? [...figures] : figures.slice(0, out)
}

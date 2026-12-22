export const PAD_X = 6
const ACT_W = 24
const ACT_MIN_W = 14
/** a long option symbol is cut with "…" rather than pushing the prices out */
const MAX_SYM_W = 96
/** a five-letter symbol: with less than this no row says what it is */
const MIN_SYM_W = 46

export type ColId = 'sym' | 'last' | 'chg' | 'pct' | 'bid' | 'ask' | 'vol' | 'high' | 'low' | 'act'

export interface ColSpec {
  id: ColId
  label: string
  align: 'left' | 'right'
  x: number
  w: number
}

/** Widest text of each column in px, without padding. */
export type TextWidths = Record<Exclude<ColId, 'act'>, number>

const COLS: { id: Exclude<ColId, 'act'>; label: string; wt: number; from?: number }[] = [
  { id: 'sym', label: 'SYMBOL', wt: 1.25 },
  { id: 'last', label: 'LAST', wt: 1.05 },
  { id: 'chg', label: 'CHG', wt: 0.95 },
  { id: 'pct', label: '%', wt: 0.95 },
  { id: 'bid', label: 'BID', wt: 1.05 },
  { id: 'ask', label: 'ASK', wt: 1.05 },
  { id: 'vol', label: 'VOL', wt: 1, from: 520 },
  { id: 'high', label: 'HIGH', wt: 1, from: 640 },
  { id: 'low', label: 'LOW', wt: 1, from: 640 }
]

/** What goes first when the numbers don't fit. CHG goes early: % says the same. */
const DROP: ColId[][] = [['high', 'low'], ['vol'], ['chg'], ['bid', 'ask'], ['pct']]

/** Columns for a grid `width`: each one holds its widest text plus a gutter, or is not shown at all. */
export function layoutCols(width: number, text: TextWidths): ColSpec[] {
  const min = (id: Exclude<ColId, 'act'>) => Math.ceil(id === 'sym' ? Math.min(text.sym, MAX_SYM_W) : text[id]) + PAD_X * 2
  const avail = Math.max(0, width - ACT_W)
  let shown = COLS.filter((c) => width > (c.from ?? 0))
  const need = () => shown.reduce((a, c) => a + min(c.id), 0)
  for (const ids of DROP) {
    if (need() <= avail) break
    shown = shown.filter((c) => !ids.includes(c.id))
  }
  // Without bid and ask there is often room for CHG again.
  const chg = shown.length === 3 && need() + min('chg') <= avail
  if (chg) shown = COLS.filter((c) => c.id === 'chg' || shown.includes(c))
  const extra = avail - need()
  let act = Math.max(ACT_MIN_W, Math.min(ACT_W, ACT_W + extra)) // the remove button slims down first
  const tight = extra < 0
  if (tight) {
    // Not even symbol + last fit: a long symbol is cut, then the remove button goes, then the price. A row always says what it is.
    const room = width - min('last') - (Math.min(Math.ceil(text.sym), MIN_SYM_W) + PAD_X + 2)
    if (room < 0) shown = shown.filter((c) => c.id === 'sym')
    else if (room < ACT_MIN_W) act = 0
  }
  const totalWt = shown.reduce((a, c) => a + c.wt, 0)
  const out: ColSpec[] = []
  let x = 0
  for (const c of shown) {
    const w = !tight ? min(c.id) + Math.floor((c.wt / totalWt) * extra) : c.id === 'sym' ? Math.max(0, width - act - (need() - min('sym'))) : min(c.id)
    out.push({ id: c.id, label: c.label, align: c.id === 'sym' ? 'left' : 'right', x, w })
    x += w
  }
  out.push({ id: 'act', label: '', align: 'right', x, w: Math.max(act, width - x) })
  return out
}

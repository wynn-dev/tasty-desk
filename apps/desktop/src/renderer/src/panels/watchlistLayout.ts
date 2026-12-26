const ACT_W = 24
const ACT_MIN_W = 14
/** The name of a stock option fits; a longer one is cut with "…" rather than pushing the prices out. */
const MAX_SYM_W = 128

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

/** One that can be chosen: the symbol and the remove button always stay. */
export type WatchlistColumnId = Exclude<ColId, 'sym' | 'act'>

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

/** As the picker lists them, which is how they stand. */
export const WATCHLIST_COLUMNS: readonly { id: WatchlistColumnId; name: string }[] = [
  { id: 'last', name: 'Last price' },
  { id: 'chg', name: 'Change' },
  { id: 'pct', name: 'Change %' },
  { id: 'bid', name: 'Bid' },
  { id: 'ask', name: 'Ask' },
  { id: 'vol', name: 'Volume' },
  { id: 'high', name: 'High' },
  { id: 'low', name: 'Low' }
]

/** A stored choice in display order. Unknown ids are dropped; anything that is not a list is the default: all of them. */
export function normalizeWatchlistColumns(saved: unknown): WatchlistColumnId[] {
  return WATCHLIST_COLUMNS.filter((c) => !Array.isArray(saved) || saved.includes(c.id)).map((c) => c.id)
}

/** What goes first when the rest doesn't fit. CHG goes early where % is there to say the same, else it goes in the place of %. The symbol always stays. */
const DROP: ColId[][] = [['high', 'low'], ['vol'], ['chg'], ['bid', 'ask'], ['pct'], ['last']]
const DROP_WITHOUT_PCT: ColId[][] = [['high', 'low'], ['vol'], ['bid', 'ask'], ['chg'], ['last']]

/** Columns for a grid `width`: each one holds its widest text plus a gutter, or is not shown at all. All of them wait for a comfortable width; a choice shows whatever has room. `keep`, the one the list is sorted by, stays longest. */
export function layoutCols(width: number, text: TextWidths, padX = 6, chosen?: readonly WatchlistColumnId[], keep?: ColId): ColSpec[] {
  const min = (id: Exclude<ColId, 'act'>) => Math.ceil(id === 'sym' ? Math.min(text.sym, MAX_SYM_W) : text[id]) + padX * 2
  const avail = Math.max(0, width - ACT_W)
  const all = !chosen || chosen.length === WATCHLIST_COLUMNS.length
  const wanted = COLS.filter((c) => (all ? c.id === keep || width > (c.from ?? 0) : c.id === 'sym' || chosen.includes(c.id)))
  let shown = wanted
  const need = () => shown.reduce((a, c) => a + min(c.id), 0)
  const gone: ColId[][] = []
  let order = !chosen || chosen.includes('pct') ? DROP : DROP_WITHOUT_PCT
  if (keep && keep !== 'sym') order = [...order.map((ids) => ids.filter((id) => id !== keep)), [keep]]
  for (const ids of order) {
    const left = shown.filter((c) => !ids.includes(c.id))
    // the remove button slims down before the last number goes
    if (need() <= (left.length === 1 ? width - ACT_MIN_W : avail)) break
    if (left.length < shown.length) gone.unshift(ids)
    shown = left
  }
  // Without bid and ask there is often room again for one that went before them. CHG never stands in for %.
  for (const ids of gone) {
    if (shown.length === 1) break
    if (ids[0] === 'chg' && gone.some((g) => g[0] === 'pct')) continue
    const before = shown
    shown = wanted.filter((c) => ids.includes(c.id) || before.includes(c))
    if (need() > avail) shown = before
  }
  const spare = Math.max(0, avail - need())
  // Room that is left goes to a name that would be cut, before it spreads the numbers.
  const more = Math.min(spare, Math.max(0, Math.ceil(text.sym) - MAX_SYM_W))
  const extra = spare - more
  const totalWt = shown.reduce((a, c) => a + c.wt, 0)
  const out: ColSpec[] = []
  let x = 0
  for (const c of shown) {
    const w = min(c.id) + (c.id === 'sym' ? more : 0) + Math.floor((c.wt / totalWt) * extra)
    out.push({ id: c.id, label: c.label, align: c.id === 'sym' ? 'left' : 'right', x, w })
    x += w
  }
  out.push({ id: 'act', label: '', align: 'right', x, w: Math.max(ACT_MIN_W, width - x) })
  return out
}

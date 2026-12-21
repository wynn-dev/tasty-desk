/**
 * Runtime switches for the bench harness, read from the process environment when the
 * app binary is launched directly (scripts/bench.mjs). Used for ablation runs only.
 */
const env: Record<string, string | undefined> = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {}

export const flags = {
  /** TD_NO_CHART=1: chart panels render an empty box */
  noChart: env.TD_NO_CHART === '1',
  /** TD_NO_LISTS=1: watchlist and chains render no rows */
  noLists: env.TD_NO_LISTS === '1',
  /** TD_RATE: updates/s per subscribed symbol (default 10, the Electron bench default) */
  rate: Number(env.TD_RATE || 10),
  /** TD_CHAIN_HALF: strikes each side of the money (default 30 → 61 strikes, as the Electron simulator lists) */
  chainHalf: Number(env.TD_CHAIN_HALF || 30),
  /** TD_LIST=fixed|virtual|plain: windowed fixed-height list (default), UI.VirtualList, or the first 48 rows unwindowed */
  list: (env.TD_LIST || 'fixed') as 'fixed' | 'virtual' | 'plain',
  /** TD_BOUND=1: quote cells are one/values text bindings (no React render per tick) */
  bound: env.TD_BOUND === '1',
  /** TD_DEMO=dock: a docking showcase layout (nested splits, tabs, a popped-out panel) instead of the bench desks */
  demo: env.TD_DEMO ?? '',
  /** TD_FLUSH=coalesce|paced, TD_PER_FRAME: see setFlushMode in lib/market.ts */
  flush: (env.TD_FLUSH || 'coalesce') as 'coalesce' | 'paced',
  perFrame: Number(env.TD_PER_FRAME || 80),
  /** TD_PLACE=1: on launch, log the displays and move window 2 to a fixed frame (placement test) */
  place: env.TD_PLACE === '1',
  /** TD_EXTRA_WINDOWS=n: open n more desks (copies of desk 1 and 2 with their own panels) for a scaling test */
  extraWindows: Number(env.TD_EXTRA_WINDOWS || 0),
  /** TD_PARA: SkiaPainter paragraph cache size (default 600) */
  paragraphCache: Number(env.TD_PARA || 600),
  /** TD_NO_DOCK=1: desks render only the top strip and status bar (bisecting) */
  noDock: env.TD_NO_DOCK === '1',
  /** TD_ONE_WINDOW=1: do not open window 2 */
  oneWindow: env.TD_ONE_WINDOW === '1',
  /** TD_NO_STATUS=1: no status bar (it re-renders once a second) */
  noStatus: env.TD_NO_STATUS === '1',
}
console.log(`ONE_FLAGS ${JSON.stringify(flags)}`)

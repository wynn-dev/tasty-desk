import { useSystemScheme } from 'one'
import { assistive, gridMode } from '../lib/assistive'
import { TEST_HOOKS } from '../lib/hooks'
import { settings } from '../lib/state'
import { useStore } from '../lib/store'
import { DARK, LIGHT, type GridPalette } from './grid/textCache'

export function useDark(): boolean {
  const pref = useStore(settings, (s) => s.appearance)
  const system = useSystemScheme()
  return pref === 'dark' || (pref === 'system' && system !== 'light')
}

export function usePalette(): GridPalette {
  return useDark() ? DARK : LIGHT
}

/** Which dense-table renderer to use; 'auto' is the benchmark winner (docs/PERFORMANCE.md). */
export function useGridMode(): 'text' | 'canvas' {
  const saved = useStore(settings, (s) => s.grid)
  // only the tests choose
  return gridMode(useStore(assistive), AUTO_GRID, TEST_HOOKS ? saved : undefined)
}

/** Set from the measurements in docs/PERFORMANCE.md. */
export const AUTO_GRID: 'text' | 'canvas' = 'canvas'

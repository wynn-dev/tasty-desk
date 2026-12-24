import { useSearchParams } from 'one'
import { Bench } from '../app/Bench'
import { TEST_HOOKS } from '../lib/hooks'

// Benchmark route; only in test builds (TD_TEST_HOOKS=1). A release build renders nothing here, and its app stays as it was (routes/_layout.tsx).
export default function BenchRoute() {
  const p = useSearchParams()
  if (!TEST_HOOKS) return null
  const mode = p.get('mode')
  return <Bench mode={mode === 'text' || mode === 'surface' ? mode : 'canvas'} seconds={Number(p.get('seconds')) || 10} rate={Number(p.get('rate')) || 900} />
}

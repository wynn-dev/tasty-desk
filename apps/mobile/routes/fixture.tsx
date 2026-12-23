// Test fixtures, reached by deep link (tastydesk:///fixture?...). Only in test
// builds (TD_TEST_HOOKS=1); a release build renders nothing here. Once applied,
// the route renders the app itself (the iOS test runner expects to stay on the
// route it opened). Parameters: see lib/fixtures.ts.
//   reset=1 (fresh=1: as a new install)  lock=0|1  lockin=<ms>  grid=text|canvas
//   biometry=<answers in turn, the last one stays: pass|fail (cancelled)|wrong (no match)|lockout>
//   pose=closed|flat|book|tabletop|iphone|auto  pair=<link>  tradekey=1  later=1  tab=<tab>  leg=<option symbol, staged at 10>
import '../app/boot'
import { useSearchParams } from 'one'
import { useEffect, useState } from 'react'
import { App } from '../app/App'
import { applyFixture } from '../lib/fixtures'
import { TEST_HOOKS } from '../lib/hooks'
import '../app/theme.css'

export default function Fixture() {
  const p = useSearchParams()
  const query = p.toString()
  const [status, setStatus] = useState('running')
  useEffect(() => {
    if (!TEST_HOOKS) return
    applyFixture(new URLSearchParams(query))
      .then(() => setStatus('done'))
      .catch((e) => setStatus(`error: ${(e as Error).message}`))
  }, [query])
  if (!TEST_HOOKS) return null
  if (status === 'done' && p.get('bare') !== '1') return <App />
  return (
    <div className="td" style={{ padding: 40 }}>
      <button type="button" data-testid="fixture-status" className="btn">
        fixture {status}
      </button>
    </div>
  )
}

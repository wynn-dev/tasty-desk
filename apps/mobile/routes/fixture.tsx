// Test fixtures, reached by deep link (tastydesk:///fixture?...). Only in test
// builds (TD_TEST_HOOKS=1); a release build renders nothing here, and its app
// stays as it was (routes/_layout.tsx). While a fixture is applied the route
// has the screen to itself; once applied, the app opens on its tab.
// Parameters: see lib/fixtures.ts.
//   reset=1 (fresh=1: as a new install)  lock=0|1  lockin=<ms>  grid=text|canvas
//   biometry=<answers in turn, the last one stays: pass|fail (cancelled)|wrong (no match)|lockout>
//   pose=closed|flat|book|tabletop|iphone|auto  pair=<link>  tradekey=1  later=1  tab=<tab>  leg=<option symbol, staged at 10>
import '../app/boot'
import { Redirect, useSearchParams } from 'one'
import { useEffect, useState } from 'react'
import { applyFixture } from '../lib/fixtures'
import { TEST_HOOKS } from '../lib/hooks'
import { pathOf } from '../lib/nav'
import { ui } from '../lib/state'
import { fixtureRan } from '../lib/testing'
import '../app/styles'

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
  const ran = status === 'done' && p.get('bare') !== '1'
  useEffect(() => {
    fixtureRan.set(ran)
    return () => fixtureRan.set(false)
  }, [ran])
  if (!TEST_HOOKS) return null
  if (ran) return <Redirect href={pathOf(ui.get().tab)} />
  return (
    <div className="td" style={{ padding: 40 }}>
      <button type="button" data-testid="fixture-status" className="btn">
        fixture {status}
      </button>
    </div>
  )
}

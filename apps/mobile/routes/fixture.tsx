// Test fixtures, reached by deep link (tastydesk:///fixture?...). Only in test
// builds (TD_TEST_HOOKS=1); a release build renders nothing here.
//   reset=1          unpair and forget everything
//   biometry=pass|fail   stub Face ID / Touch ID answers
//   lock=0|1         lock on open; 1 also locks now
//   grid=text|canvas dense-table renderer
//   pose=closed|flat|book|tabletop|iphone|auto   force a window shape
//   pair=<link>      pair with this tdsrv pairing link
//   tradekey=1       register the trade key once connected
//   later=1          skip the trade-key prompt
//   tab=watch|chart|chain|trade|account
import { useRouter, useSearchParams } from 'one'
import { One } from 'one'
import { useEffect, useState } from 'react'
import { conn, pair, setUpTradeKey, unpair } from '../lib/conn'
import { TEST_HOOKS } from '../lib/hooks'
import { initLock, lock, lockNow } from '../lib/lock'
import { settings, ui, type CompactTab } from '../lib/state'
import { DUO_POSES, layoutOverride } from '../lib/testing'
import { newTicket } from '../lib/orders'
import '../app/theme.css'

const wait = (pred: () => boolean, ms: number) =>
  new Promise<boolean>((resolve) => {
    const t0 = Date.now()
    const tick = () => (pred() ? resolve(true) : Date.now() - t0 > ms ? resolve(false) : setTimeout(tick, 50))
    tick()
  })

export default function Fixture() {
  const p = useSearchParams()
  const router = useRouter()
  const [status, setStatus] = useState('running')
  useEffect(() => {
    if (!TEST_HOOKS) return
    void (async () => {
      try {
        if (p.get('reset') === '1') {
          await unpair()
          for (const k of One.Storage.getAllKeys()) if (k.startsWith('td.')) One.Storage.removeItem(k)
          newTicket()
        }
        const bio = p.get('biometry')
        if (bio) One.Storage.setItem('td.test.biometry', bio)
        const grid = p.get('grid')
        if (grid === 'text' || grid === 'canvas') settings.set((s) => ({ ...s, grid }))
        const pose = p.get('pose')
        if (pose) layoutOverride.set(pose === 'auto' ? null : (DUO_POSES[pose] ?? null))
        const tab = p.get('tab')
        if (tab) ui.set((s) => ({ ...s, tab: tab as CompactTab, chartFullscreen: false }))
        if (p.get('later') === '1') One.Storage.setItem('td.tradekey.later', String(Date.now()))
        const link = p.get('pair')
        if (link) await pair({ link, name: 'Test iPhone' })
        if (p.get('tradekey') === '1') {
          if (!(await wait(() => conn.get().state === 'ready' && conn.get().tradeKey !== 'unknown', 8000))) throw new Error('not connected')
          if (conn.get().tradeKey === 'setup') await setUpTradeKey()
        }
        const l = p.get('lock')
        if (l === '0' || l === '1') {
          settings.set((s) => ({ ...s, lockOnOpen: l === '1' }))
          if (l === '1') lockNow()
          else lock.set({ locked: false, prompting: false })
        } else initLock(false)
        setStatus('done')
        setTimeout(() => router.replace('/'), 50)
      } catch (e) {
        setStatus(`error: ${(e as Error).message}`)
      }
    })()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  if (!TEST_HOOKS) return null
  return (
    <div className="td" style={{ padding: 40 }}>
      <button type="button" data-testid="fixture-status" className="btn">
        fixture {status}
      </button>
    </div>
  )
}

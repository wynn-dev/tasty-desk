import './theme.css'
import { One } from 'one'
import { useEffect, useState } from 'react'
import { watchCache } from '../lib/cache'
import { conn, start, watchAppState } from '../lib/conn'
import { lock, noteActivity, watchLock } from '../lib/lock'
import { mark } from '../lib/perf'
import { readJson, writeJson } from '../lib/persist'
import { useStore } from '../lib/store'
import { ApprovalSheet, LockCover } from './Overlays'
import { Pairing, TradeKeySetup } from './Pairing'
import { Shell } from './Shell'
import { TEST_HOOKS } from '../lib/hooks'
import { applyFixture } from '../lib/fixtures'
import * as UI from 'one/ui'
import { useDark } from './theme'

export function App({ pairLink }: { pairLink?: string } = {}) {
  const paired = useStore(conn, (c) => !!c.pairing)
  const tradeKey = useStore(conn, (c) => c.tradeKey)
  const locked = useStore(lock, (s) => s.locked)
  const dark = useDark()
  const [link, setLink] = useState<string | undefined>(pairLink)
  const [keyLater, setKeyLater] = useState(() => !!readJson<number>('td.tradekey.later'))

  useEffect(() => {
    // the first frame (cached content, or the pairing screen) is on screen
    requestAnimationFrame(() => requestAnimationFrame(() => mark('firstContent')))
    const offs = [watchAppState(), watchLock(), watchCache()]
    void start()
    const onUrl = (url: string | null) => {
      if (url && url.startsWith('tastydesk://pair')) setLink(url)
    }
    void One.Linking.initialURL().then(onUrl)
    offs.push(One.Linking.subscribe(onUrl))
    return () => offs.forEach((o) => o())
  }, [])

  useEffect(() => {
    if (paired) void start()
  }, [paired])

  return (
    <UI.ReservedRegions.Provider style={{ flex: 1 }}>
    <div className={dark ? 'td' : 'td td-light'} onPointerDown={noteActivity} style={{ position: 'relative' }}>
      {paired ? <Shell /> : <Pairing initialLink={link} />}
      {paired && tradeKey === 'setup' && !keyLater && !locked ? (
        <TradeKeySetup
          onSkip={() => {
            writeJson('td.tradekey.later', Date.now())
            setKeyLater(true)
          }}
        />
      ) : null}
      {paired ? <ApprovalSheet /> : null}
      <LockCover />
      {TEST_HOOKS ? <FixtureControl /> : null}
    </div>
    </UI.ReservedRegions.Provider>
  )
}

/** Test builds only: change fixtures without reopening the app (one open() per test on iOS). */
function FixtureControl() {
  const [cmd, setCmd] = useState('')
  const [result, setResult] = useState('idle')
  // mid-left edge: away from the status bar (system touches) and the tab bar
  const tiny = { position: 'absolute', width: 14, height: 14, opacity: 0.02, fontSize: 1, zIndex: 100, padding: 0, border: 0 } as const
  return (
    <>
      <input data-testid="fixture-cmd" aria-label="fixture" value={cmd} onChange={(e) => setCmd((e.target as HTMLInputElement).value)} style={{ ...tiny, left: 0, top: 300 }} />
      <button
        type="button"
        data-testid="fixture-apply"
        style={{ ...tiny, left: 0, top: 320 }}
        onClick={() => {
          setResult('running')
          applyFixture(new URLSearchParams(cmd))
            .then(() => setResult(`done ${cmd}`))
            .catch((e) => setResult(`error ${(e as Error).message}`))
        }}
      >
        apply
      </button>
      <button type="button" data-testid="fixture-result" style={{ ...tiny, left: 0, top: 340 }}>
        {result}
      </button>
    </>
  )
}

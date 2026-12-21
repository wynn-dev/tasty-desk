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
import * as UI from 'one/ui'
import { useDark } from './theme'

export function App() {
  const paired = useStore(conn, (c) => !!c.pairing)
  const tradeKey = useStore(conn, (c) => c.tradeKey)
  const locked = useStore(lock, (s) => s.locked)
  const dark = useDark()
  const [link, setLink] = useState<string | undefined>()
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
    </div>
    </UI.ReservedRegions.Provider>
  )
}

import './styles'
import { Fragment, useEffect, useState, type ReactNode } from 'react'
import { watchCache } from '../lib/cache'
import { conn, start, watchAppState } from '../lib/conn'
import { newInstall, setNewInstall } from '../lib/install'
import { noteActivity, watchLock } from '../lib/lock'
import { watchLinks } from '../lib/openedLink'
import { mark } from '../lib/perf'
import { readJson, writeJson } from '../lib/persist'
import { ui } from '../lib/state'
import { useStore } from '../lib/store'
import { ApprovalSheet, LockCover } from './Overlays'
import { OrderSheets } from './OrderSheets'
import { BarSheets } from './BarSheets'
import { FloatingNotices } from './Notices'
import { NewInstallNote, Pairing, TradeKeySetup } from './Pairing'
import { TextProbe } from './TextProbe'
import { TicketPlace } from './TicketPlace'
import { Window } from './Window'
import { TEST_HOOKS } from '../lib/hooks'
import { FixtureControl } from './FixtureControl'
import * as UI from 'one/ui'
import { useDark } from './theme'
import { inSheets } from '../lib/testing'

if (TEST_HOOKS) inSheets.controls = FixtureControl

/** `children`: the system's tabs, drawn once this iPhone is set up. */
export function App({ children }: { children: ReactNode }) {
  const paired = useStore(conn, (c) => !!c.pairing)
  const tradeKey = useStore(conn, (c) => c.tradeKey)
  const isNew = useStore(newInstall)
  // an open sheet, and what it was told, belong to the server and environment they came from
  const desk = useStore(conn, (c) => `${c.pairing?.serverId} ${c.status?.env}`)
  const dark = useDark()
  const [keyLater, setKeyLater] = useState(() => !!readJson<number>('td.tradekey.later'))

  useEffect(() => {
    // the first frame (cached content, or the pairing screen) is on screen
    requestAnimationFrame(() => requestAnimationFrame(() => mark('firstContent')))
    const offs = [watchAppState(), watchLock(), watchCache()]
    void start()
    watchLinks()
    return () => offs.forEach((o) => o())
  }, [])

  return (
    <UI.ReservedRegions.Provider style={{ flex: 1 }}>
    <TextProbe />
    <Window />
    <div className={dark ? 'td' : 'td td-light'} onPointerDown={noteActivity} style={{ position: 'relative' }}>
      {!paired ? (
        <Pairing />
      ) : isNew ? (
        <NewInstallNote onDone={() => setNewInstall(false)} />
      ) : tradeKey === 'setup' && !keyLater ? (
        // instead of the desk, not over it: VoiceOver reads what lies behind a cover
        <TradeKeySetup
          onSkip={() => {
            writeJson('td.tradekey.later', Date.now())
            setKeyLater(true)
          }}
        />
      ) : (
        <Fragment key={desk}>
          {children}
          <FloatingNotices />
          <TicketPlace />
          <BarSheets />
        </Fragment>
      )}
      {paired ? <OrderSheets /> : null}
      {paired ? <ApprovalSheet /> : null}
      <LockCover />
      {TEST_HOOKS ? <FixtureControl /> : null}
    </div>
    </UI.ReservedRegions.Provider>
  )
}

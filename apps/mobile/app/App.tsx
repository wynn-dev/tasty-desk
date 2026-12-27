import './styles'
import { Fragment, useEffect, useState, type ReactNode } from 'react'
import { watchCache } from '../lib/cache'
import { conn, start, watchAppState } from '../lib/conn'
import { chooseLayout } from '../lib/layout'
import { newInstall, setNewInstall } from '../lib/install'
import { noteActivity, watchLock } from '../lib/lock'
import { watchLinks } from '../lib/openedLink'
import { mark } from '../lib/perf'
import { readJson, writeJson } from '../lib/persist'
import { ui } from '../lib/state'
import { useStore } from '../lib/store'
import { auditing } from '../lib/testing'
import { forcedText, measuredText } from '../lib/textScale'
import { auditScreen } from './audit'
import { ApprovalSheet, LockCover } from './Overlays'
import { OrderSheets } from './OrderSheets'
import { BarSheets } from './BarSheets'
import { FloatingNotices } from './Notices'
import { NewInstallNote, Pairing, TradeKeySetup } from './Pairing'
import { useWindowShape } from './reserve'
import { TextProbe } from './TextProbe'
import { TicketPlace } from './TicketPlace'
import { Window } from './Window'
import { TEST_HOOKS } from '../lib/hooks'
import { applyFixture } from '../lib/fixtures'
import * as UI from 'one/ui'
import { useDark } from './theme'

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

/** Test builds only: change fixtures without reopening the app (one open() per test on iOS). */
function FixtureControl() {
  const [cmd, setCmd] = useState('')
  const [result, setResult] = useState('idle')
  const shape = useWindowShape()
  const mode = chooseLayout(shape)
  const watching = useStore(auditing)
  useEffect(() => {
    if (!watching) return
    let last = ''
    const t = setInterval(() => {
      let found: string[]
      try {
        found = auditScreen(shape)
      } catch (e) {
        found = [`failed: ${(e as Error).message}`]
      }
      const now = `AUDIT ${shape.width}x${shape.height} text ${forcedText.get() ?? measuredText.get()} ${ui.get().tab}: ${found.length ? `\n  ${found.join('\n  ')}` : 'readable'}`
      if (now !== last) console.log((last = now))
    }, 1500)
    return () => clearInterval(t)
  }, [watching, shape])
  // mid-left edge: away from the status bar (system touches) and the tab bar
  const tiny = { position: 'absolute', width: 14, height: 14, opacity: 0.02, fontSize: 1, zIndex: 100, padding: 0, border: 0 } as const
  return (
    <div data-audit="skip" style={{ position: 'absolute', left: 0, top: 300 }}>
      <input data-testid="fixture-cmd" aria-label="fixture" value={cmd} onChange={(e) => setCmd((e.target as HTMLInputElement).value)} style={{ ...tiny, left: 0, top: 0 }} />
      <span data-testid="layout-mode" style={{ ...tiny, left: 0, top: 60 }}>
        {[mode.mode, 'columns' in mode ? mode.columns : 'axis' in mode ? mode.axis : ''].filter(Boolean).join('-')}
      </span>
      <button
        type="button"
        data-testid="fixture-apply"
        style={{ ...tiny, left: 0, top: 20 }}
        onClick={() => {
          setResult('running')
          // `audit` answers with what cannot be read on the screen now (lib/audit.ts)
          const run = cmd === 'audit' ? Promise.resolve(auditScreen(shape).join(' | ') || 'readable') : applyFixture(new URLSearchParams(cmd)).then(() => `done ${cmd}`)
          run
            .then(setResult)
            .catch((e) => setResult(`error ${(e as Error).message}`))
        }}
      >
        apply
      </button>
      <button type="button" data-testid="fixture-result" style={{ ...tiny, left: 0, top: 40 }}>
        {result}
      </button>
    </div>
  )
}

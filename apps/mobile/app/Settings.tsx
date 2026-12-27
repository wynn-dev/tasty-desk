// Settings: server and device (permissions, trade key), read-only, lock,
// appearance, diagnostics (startup budgets), about, unpair.
import { useEffect, useRef, useState } from 'react'
import { APP_VERSION, conn, setReadOnly, setUpTradeKey, unpair } from '../lib/conn'
import { connWords, lastReady } from '../lib/connWords'
import { biometry } from '../lib/device'
import { tradeGate } from '../lib/gate'
import { haptic } from '../lib/haptics'
import { changeSettings } from '../lib/lock'
import { budgets, perf } from '../lib/perf'
import { permissionWords, readOnlyWords } from '../lib/permissions'
import { stats } from '../lib/quotes'
import { settings, type Appearance } from '../lib/state'
import { useStore } from '../lib/store'
import { pt } from '../lib/textScale'
import { ActButton } from './ActButton'
import { EnvTag } from './bits'
import { SettingMenu } from './SettingMenu'
import { SettingSwitch } from './SettingSwitch'

function Row({ k, children }: { k: string; children: React.ReactNode }) {
  return (
    <div className="row" style={{ columnGap: 14, rowGap: 4, minHeight: 44, flexWrap: 'wrap' }}>
      <span style={{ fontSize: pt(17) }}>{k}</span>
      <div className="row muted" style={{ flex: `1 1 ${pt(125)}`, justifyContent: 'flex-end', textAlign: 'right', flexWrap: 'wrap', columnGap: 8, rowGap: 3, fontSize: pt(16), overflowWrap: 'anywhere' }}>
        {children}
      </div>
    </div>
  )
}

function Section({ title, children, testID }: { title: string; children: React.ReactNode; testID?: string }) {
  return (
    <div className="col" style={{ flex: 'none', gap: 4 }} data-testid={testID}>
      <span className="section-head" role="heading" style={{ marginBottom: 6 }}>{title}</span>
      {children}
    </div>
  )
}

/** Asked where the button was, and in view whole. */
function Ask({ words, no, yes, testID, onNo, onYes }: { words: string[]; no: string; yes: string; testID: string; onNo: () => void; onYes: () => void }) {
  const box = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    requestAnimationFrame(() => box.current?.scrollIntoView({ block: 'center' }))
  }, [])
  return (
    <div ref={box} className="col" style={{ gap: 8 }} data-testid={`${testID}-ask`}>
      {words.map((w) => (
        <span key={w} style={{ fontSize: pt(15) }}>
          {w}
        </span>
      ))}
      <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
        <button type="button" className="btn" style={{ flex: `1 1 ${pt(135)}`, minHeight: 44 }} onClick={onNo} data-testid={`${testID}-keep`}>
          {no}
        </button>
        <ActButton terms={words.join('\n')} className="btn btnDanger" style={{ flex: `1 1 ${pt(135)}`, minHeight: 44 }} onAct={onYes} data-testid={`${testID}-confirm`}>
          {yes}
        </ActButton>
      </div>
    </div>
  )
}

export function Settings() {
  const c = useStore(conn)
  const s = useStore(settings)
  const p = useStore(perf)
  const gate = tradeGate(c)
  const why = gate.reason ?? gate.modifyReason
  const bio = biometry()
  const [ask, setAsk] = useState<'readOnly' | 'unpair' | null>(null)
  const [error, setError] = useState<{ row: string; message: string }>()
  const [busy, setBusy] = useState<string>()
  const b = budgets(p)
  const perms = c.device?.permissions ?? []
  const allowed = permissionWords(perms)
  const live = c.state === 'ready'
  const since = useStore(lastReady)
  const readOnly = !!c.status?.readOnly
  const fixed = c.status?.readOnlyLocked
  const needsAdmin = readOnly && !perms.includes('admin')
  // Another device may turn it on while this one asks.
  const asksReadOnly = ask === 'readOnly' && live && !readOnly
  const run = async (row: string, action: () => Promise<void>) => {
    setAsk(null)
    setBusy(row)
    setError(undefined)
    try {
      await action()
      haptic.success()
    } catch (e) {
      setError({ row, message: (e as Error).message })
    } finally {
      setBusy(undefined)
    }
  }
  const feedback = (row: string) => (
    <div style={{ minHeight: pt(18), fontSize: pt(14) }}>
      {error?.row === row ? <span role="alert" className="down">{error.message}</span> : null}
    </div>
  )

  return (
    <div className="col" style={{ flex: 'none', width: '100%', maxWidth: 620, boxSizing: 'border-box', alignSelf: 'center', padding: '16px 20px 36px', gap: 22 }} data-testid="settings">
      <Section title="Server">
        <Row k="Address"><span>{c.pairing?.url ?? '–'}</span></Row>
        <Row k="Name">
          <span>{c.pairing?.serverName ?? '–'}</span>
          <EnvTag env={c.status?.env} />
        </Row>
        <Row k="Version"><span>{c.serverVersion ?? '–'}</span></Row>
        <Row k="Connection">
          <span className={live ? 'up' : 'accent'} data-testid="settings-conn">
            {live ? 'Live' : connWords(c, since).trouble?.replace('Offline', 'Not connected')}
          </span>
          {!live && c.error ? <span>{c.closeCode === 4403 ? 'This iPhone was removed from the server.' : c.error}</span> : null}
        </Row>
        <Row k="tastytrade">
          {live ? (
            <>
              <span className={c.status?.api === 'connected' ? 'up' : 'accent'}>API {c.status?.api ?? '–'}</span>
              <span className={c.status?.marketData === 'connected' ? 'up' : 'accent'}>quotes {c.status?.marketData ?? '–'}</span>
              <span className={c.status?.account === 'connected' ? 'up' : 'accent'}>account {c.status?.account ?? '–'}</span>
            </>
          ) : <span>Unknown while the server is not connected</span>}
        </Row>
        <Row k="Read only">
          {fixed || needsAdmin ? <span>{fixed ? 'Locked on the server' : 'Needs admin to turn off'}</span> : null}
          <div data-testid="settings-readonly">
            <SettingSwitch key={String(asksReadOnly || !!busy)} label="Read only" on={readOnly} testID="readonly"
              disabled={!live || !!fixed || needsAdmin || asksReadOnly || !!busy}
              change={() => readOnly ? void run('readonly', () => setReadOnly(false)) : setAsk('readOnly')} />
          </div>
        </Row>
        {asksReadOnly ? (
          <Ask words={readOnlyWords(perms)} no="Keep trading" yes="Turn on" testID="readonly" onNo={() => setAsk(null)} onYes={() => void run('readonly', () => setReadOnly(true))} />
        ) : feedback('readonly')}
      </Section>

      <Section title="This iPhone">
        <Row k="Name"><span>{c.device?.name ?? '–'}</span></Row>
        <Row k="Device ID"><span>{c.device?.id ?? c.pairing?.deviceId ?? '–'}</span></Row>
        <Row k="Allowed">
          <span data-testid="settings-permissions">{allowed.has}</span>
          {allowed.not ? <span>{allowed.not}</span> : null}
        </Row>
        <Row k="Device key">
          <span>{c.secureEnclave === undefined ? '–' : c.secureEnclave ? 'Secure Enclave' : 'Keychain (no Secure Enclave)'}</span>
        </Row>
        <Row k="Trade key">
          <span data-testid="settings-tradekey">
            {c.tradeKey === 'ready' ? `On, every order needs ${bio.name}` : c.tradeKey === 'setup' ? 'Off' :
              c.tradeKey === 'reset' ? 'Needs a reset on the server' : c.tradeKey === 'oldServer' ? 'Off, update tdsrv on the server' : c.tradeKey}
          </span>
          {c.tradeKey === 'setup' ? (
            <button type="button" className="btn btnPrimary" style={{ minHeight: 44 }} disabled={!!busy || !live} onClick={() => void run('key', setUpTradeKey)}>
              Turn on with {bio.name}
            </button>
          ) : null}
        </Row>
        {c.tradeKey === 'setup' ? feedback('key') : null}
        <Row k="Trading"><span className={why ? 'accent' : 'up'}>{why ?? 'Enabled'}</span></Row>
      </Section>

      <Section title="Lock">
        <Row k="When opened"><SettingSwitch label={`${bio.name} when opened`} on={s.lockOnOpen} change={(lockOnOpen) => changeSettings({ lockOnOpen })} /></Row>
        <Row k="After idle">
          <SettingMenu label="After idle" testID="settings-lock-after" value={s.lockAfterMinutes} choices={[1, 5, 15, 60, 0]}
            describe={(v) => v === 0 ? 'Never' : v === 1 ? '1 minute' : `${v} minutes`} change={(lockAfterMinutes) => changeSettings({ lockAfterMinutes })} />
        </Row>
        {bio.state === 'none' || bio.state === 'off' ? <span className="accent">{bio.name} is not set up on this iPhone, so the app cannot lock.</span> : null}
      </Section>

      <Section title="Display">
        <Row k="Appearance">
          <SettingMenu<Appearance> label="Appearance" value={s.appearance} choices={['dark', 'system', 'light']}
            describe={(v) => ({ dark: 'Dark', system: 'System', light: 'Light' })[v]} change={(appearance) => changeSettings({ appearance })} />
        </Row>
        <Row k="Haptics"><SettingSwitch label="Haptics" on={s.haptics} change={(haptics) => changeSettings({ haptics })} /></Row>
        <Row k="Strikes">
          <SettingMenu label="Strikes" value={s.chainStrikes} choices={[8, 12, 20, 30]} describe={(v) => `±${v}`} change={(chainStrikes) => changeSettings({ chainStrikes })} />
        </Row>
      </Section>

      <Section title="Diagnostics" testID="diagnostics">
        <Row k="Cold start">
          <span data-testid="perf-first-content">content {b.firstContent ?? '–'} ms</span>
          <span data-testid="perf-first-live">live {b.firstLive ?? '–'} ms</span>
          <span>from {b.base} start</span>
        </Row>
        <Row k="Back to live">
          <span data-testid="perf-resume">{b.resume ?? '–'} ms</span>
          {p.resumes.length > 1 ? <span>last {p.resumes.length}: {p.resumes.join(', ')}</span> : null}
        </Row>
        <Row k="Quote stream"><span>{stats.updates} updates, {stats.flushes} frames</span></Row>
        <Row k="Batches"><span>{stats.batches}</span></Row>
      </Section>

      <Section title="About">
        <Row k="Version"><span>Tasty Desk {APP_VERSION} for iPhone</span></Row>
        <Row k="Data"><span>Market and account data from tastytrade via your own Tasty Desk server</span></Row>
        <Row k="Charts"><span>Tasty Desk chart engine</span></Row>
        <span className="muted" style={{ fontSize: pt(15), marginBottom: 16 }}>Not affiliated with tastytrade, Inc. Trading involves risk.</span>
        {ask === 'unpair' ? (
          <Ask
            words={[`Deletes both keys on this iPhone. To stop the server trusting it now, also run tdsrv devices revoke ${c.device?.id ?? '<id>'}.`]}
            no="Keep"
            yes="Unpair"
            testID="unpair"
            onNo={() => setAsk(null)}
            onYes={() => void run('unpair', unpair)}
          />
        ) : (
          <button type="button" className="btn btnDanger" style={{ minHeight: 50 }} disabled={!!busy} onClick={() => setAsk('unpair')} data-testid="unpair">
            Unpair this iPhone
          </button>
        )}
        {feedback('unpair')}
      </Section>
    </div>
  )
}

import { envLabel } from '@tasty-desk/core/orderWords'
import { iOS } from 'one/ios'
import { useContext, useLayoutEffect, useState } from 'react'
import { APP_VERSION, conn, setReadOnly, setUpTradeKey, unpair } from '../lib/conn'
import { connWords, lastReady } from '../lib/connWords'
import { biometry } from '../lib/device'
import { tradeGate } from '../lib/gate'
import { haptic } from '../lib/haptics'
import { changeSettings } from '../lib/lock'
import { asking } from '../lib/nav'
import { permissionWords, readOnlyWords } from '../lib/permissions'
import { settings, type Appearance } from '../lib/state'
import { useStore } from '../lib/store'
import { pt } from '../lib/textScale'
import { ActButton } from './ActButton'
import { usePaneInsets } from './Page'
import { ScreenShown } from './visible'
import { formRow, PickerRow, SettingsForm, ToggleRow, Value } from './SettingsForm'

/** Keep the confirmation in view, clear of the scrolling form. */
function Ask({ words, no, yes, testID, onNo, onYes }: { words: string[]; no: string; yes: string; testID: string; onNo: () => void; onYes: () => void }) {
  const { bottom } = usePaneInsets()
  const shown = useContext(ScreenShown)
  useLayoutEffect(() => {
    asking.set(shown)
    return () => asking.set(false)
  }, [shown])
  return (
    <div className="col scroll" style={{ gap: 12, marginBottom: bottom, maxHeight: '85%', padding: '16px 20px', backgroundColor: 'var(--raised)' }} data-testid={`${testID}-ask`}>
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

export function Settings({ onDiagnostics }: { onDiagnostics?: () => void } = {}) {
  const c = useStore(conn)
  const s = useStore(settings)
  const gate = tradeGate(c)
  const why = gate.reason ?? gate.modifyReason ?? gate.previewReason
  const bio = biometry()
  const [ask, setAsk] = useState<'readOnly' | 'unpair' | null>(null)
  const [error, setError] = useState<{ row: string; message: string }>()
  const [busy, setBusy] = useState<string>()
  const perms = c.device?.permissions ?? []
  const allowed = permissionWords(perms)
  const live = c.state === 'ready'
  const since = useStore(lastReady)
  const readOnly = !!c.status?.readOnly
  const fixed = live && c.status?.readOnlyLocked
  const needsAdmin = live && readOnly && !perms.includes('admin')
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
  const trouble = ([
    ['tastytrade API', c.status?.api],
    ['Quotes', c.status?.marketData],
    ['Account', c.status?.account]
  ] as const).filter(([, state]) => state !== 'connected')
  const feedback = (row: string) => error?.row === row ? <iOS.Text text={error.message} swiftStyle={{ foregroundStyle: '#ff453a' }} /> : null
  const server = c.pairing?.serverName ?? '–'
  const key = c.tradeKey === 'ready' ? `On, every order needs ${bio.name}` : c.tradeKey === 'setup' ? 'Off' :
    c.tradeKey === 'reset' ? 'Needs a reset on the server' : c.tradeKey === 'oldServer' ? 'Off, update tdsrv on the server' : c.tradeKey

  return (
    <div className="col grow" data-testid="settings-conn">
      <SettingsForm testID="settings">
        <iOS.Section title="Connection" footer="Read only stops trading on every device.">
          <Value label="Server" value={live ? `${server} (${envLabel(c.status?.env)})` : server} />
          {live ? trouble.length ? trouble.map(([part, state]) => (
            <Value key={part} label={part} value={state ? state[0].toUpperCase() + state.slice(1) : 'Unknown'} />
          )) : <Value label="tastytrade" value="Connected" /> : (
            <Value label="Status" value={connWords(c, since).trouble ?? 'Offline'} />
          )}
          {!live && c.error ? <iOS.Text text={c.closeCode === 4403 ? 'This iPhone was removed from the server.' : c.error} /> : null}
          {live ? (
            <ToggleRow key={String(asksReadOnly || !!busy)} label="Read only" on={readOnly} testID="readonly"
              disabled={!!fixed || needsAdmin || asksReadOnly || !!busy}
              change={() => readOnly ? void run('readonly', () => setReadOnly(false)) : setAsk('readOnly')} />
          ) : <Value label="Read only" value="Unknown" />}
          {fixed || needsAdmin ? <iOS.Text text={fixed ? 'Locked on the server' : 'Needs admin to turn off'} /> : null}
          {feedback('readonly')}
        </iOS.Section>

        <iOS.Section title="This iPhone" footer={live && !readOnly ? allowed : undefined}>
          <Value label="Trade key" value={key} testID="settings-tradekey" />
          {c.tradeKey === 'setup' ? (
            <iOS.Button label={`Turn on with ${bio.name}`} swiftStyle={{ ...formRow, disabled: !!busy || !live }} onPress={() => void run('key', setUpTradeKey)} />
          ) : null}
          {feedback('key')}
          <Value label="Trading" value={why ?? 'Enabled'} />
          <Value label="Device key" value={c.secureEnclave === undefined ? '–' : c.secureEnclave ? 'Secure Enclave' : 'Keychain (no Secure Enclave)'} />
        </iOS.Section>

        <iOS.Section title="Lock" footer={bio.state === 'none' || bio.state === 'off' ? `${bio.name} is not set up on this iPhone, so the app cannot lock.` : undefined}>
          <ToggleRow label={`${bio.name} when opened`} on={s.lockOnOpen} change={(lockOnOpen) => changeSettings({ lockOnOpen })} />
          <PickerRow label="After idle" testID="settings-lock-after" value={s.lockAfterMinutes} choices={[1, 5, 15, 60, 0]}
            describe={(v) => v === 0 ? 'Never' : v === 1 ? '1 minute' : `${v} minutes`} change={(lockAfterMinutes) => changeSettings({ lockAfterMinutes })} />
        </iOS.Section>

        <iOS.Section title="Display">
          <PickerRow<Appearance> label="Appearance" value={s.appearance} choices={['dark', 'system', 'light']}
            describe={(v) => ({ dark: 'Dark', system: 'System', light: 'Light' })[v]} change={(appearance) => changeSettings({ appearance })} />
          <ToggleRow label="Haptics" on={s.haptics} change={(haptics) => changeSettings({ haptics })} />
          <PickerRow label="Strikes" value={s.chainStrikes} choices={[8, 12, 20, 30]} describe={(v) => `±${v}`} change={(chainStrikes) => changeSettings({ chainStrikes })} />
        </iOS.Section>

        <iOS.Section title="About" footer="Market and account data from tastytrade via your own Tasty Desk server. Not affiliated with tastytrade, Inc. Trading involves risk.">
          <Value label="Tasty Desk for iPhone" value={APP_VERSION} />
          <Value label="Charts" value="Tasty Desk chart engine" />
          <Value label="Device" value={c.device?.name ?? '–'} />
          <Value label="Address" value={c.pairing?.url ?? '–'} />
          <Value label="Server version" value={c.serverVersion ?? '–'} />
          <iOS.Button swiftStyle={formRow} onPress={onDiagnostics} testID="settings-diagnostics">
            <iOS.HStack>
              <iOS.Text text="Diagnostics" />
              <iOS.Spacer />
              <iOS.Image systemName="chevron.right" swiftStyle={{ foregroundStyle: '#8e8e93' }} />
            </iOS.HStack>
          </iOS.Button>
        </iOS.Section>

        <iOS.Section>
          <iOS.Button label="Unpair this iPhone" buttonRole="destructive" swiftStyle={{ ...formRow, disabled: !!busy }} onPress={() => setAsk('unpair')} testID="unpair" />
          {feedback('unpair')}
        </iOS.Section>
      </SettingsForm>
      {asksReadOnly ? (
        <Ask words={readOnlyWords(perms)} no="Keep trading" yes="Turn on" testID="readonly" onNo={() => setAsk(null)} onYes={() => void run('readonly', () => setReadOnly(true))} />
      ) : ask === 'unpair' ? (
        <Ask
          words={[`Deletes both keys on this iPhone. To stop the server trusting it now, also run tdsrv devices revoke ${c.device?.id ?? '<id>'}.`]}
          no="Keep"
          yes="Unpair"
          testID="unpair"
          onNo={() => setAsk(null)}
          onYes={() => void run('unpair', unpair)}
        />
      ) : null}
    </div>
  )
}

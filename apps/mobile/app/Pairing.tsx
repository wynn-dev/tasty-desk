// Every link, including a scan, stops at the address before it pairs.
import { One } from 'one'
import { iOS } from 'one/ios'
import { Spinner } from 'one/ui'
import { useEffect, useRef, useState } from 'react'
import { conn, pair, setUpTradeKey } from '../lib/conn'
import { biometry } from '../lib/device'
import { haptic } from '../lib/haptics'
import { useKeyboardHeight } from '../lib/keyboard'
import { offered, opened } from '../lib/openedLink'
import { pairWith } from '../lib/pairForm'
import { orderPermissions, permissionWords } from '../lib/permissions'
import { useStore } from '../lib/store'
import { pt, useTextScale } from '../lib/textScale'
import { PairingArt } from './PairingArt'
import { pairingError } from './PairingError'
import { Sign } from './Sign'
import { usePage } from './reserve'
import { canScan, scanQr } from './scanQr'

const main = { minHeight: 50, fontSize: pt(17), flex: 'none', padding: '10px 16px', borderRadius: 60 }
const quiet = { minHeight: 46, flex: `1 1 ${pt(140)}`, padding: '8px 10px' }

function Busy() {
  const [show, setShow] = useState(false)
  useEffect(() => {
    const timer = setTimeout(() => setShow(true), 300)
    return () => clearTimeout(timer)
  }, [])
  return show ? <Spinner size="regular" /> : null
}

export function Pairing() {
  const shown = useStore(opened, (o) => (o && 'offer' in o ? o.offer : undefined))
  const [link, setLink] = useState(shown ?? '')
  const [manual, setManual] = useState(false)
  const [url, setUrl] = useState('')
  const [code, setCode] = useState('')
  const [name, setName] = useState('iPhone')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const [help, setHelp] = useState(false)
  const page = usePage()
  const keys = useKeyboardHeight()
  const field = useRef<HTMLElement | null>(null)
  const codeField = useRef<HTMLInputElement | null>(null)
  const result = useRef<HTMLDivElement | null>(null)
  const showField = () => field.current?.scrollIntoView({ block: 'center' })
  const scan = canScan()
  const scale = useTextScale()

  useEffect(() => {
    if (keys) requestAnimationFrame(showField)
  }, [keys])
  useEffect(() => {
    if (!shown) return
    setLink(shown)
    setManual(false)
    setHelp(false)
    setError(undefined)
    One.Keyboard.dismiss()
  }, [shown])
  useEffect(() => {
    if (error) requestAnimationFrame(() => result.current?.scrollIntoView({ block: 'nearest' }))
  }, [error])

  let offer: ReturnType<typeof offered> | undefined
  let refused
  if (link) {
    try {
      offer = offered(link)
    } catch (e) {
      refused = pairingError((e as Error).message)
    }
  }

  function reset(typing = false) {
    One.Keyboard.dismiss()
    opened.set(null)
    setLink('')
    setManual(typing)
    setHelp(false)
    setError(undefined)
  }

  async function attempt(run: () => Promise<void>) {
    One.Keyboard.dismiss()
    setBusy(true)
    setError(undefined)
    try {
      await run()
    } catch (e) {
      haptic.error()
      setError(pairingError((e as Error).message))
    } finally {
      setBusy(false)
    }
  }

  function showLink(value: string) {
    reset()
    if (value.trim()) setLink(value.trim())
    else setError('No link to paste. Copy the link printed by tdsrv pair.')
  }

  const scanLink = () => attempt(async () => {
    const value = await scanQr()
    if (value) showLink(value)
  })

  const go = () => {
    if (busy || (!manual && !offer)) return
    void attempt(async () => {
      await pair(pairWith({ manual, link, url, code, name }))
      haptic.success()
    })
  }
  const problem = error ?? refused
  const welcome = !manual && !link
  return (
    <div className="col scroll grow" data-testid="pairing" style={{ ...page.room, marginBottom: keys }}
      onFocus={(e) => {
        field.current = e.target as HTMLElement
        if (keys) showField()
      }}
    >
      <div className="col" style={{ flex: '1 0 auto', width: '100%', maxWidth: 620, alignSelf: 'center', justifyContent: 'center', boxSizing: 'border-box' }}>
        {welcome && !keys && !help ? <PairingArt /> : null}
        <div className="col" style={{ ...page.pad, paddingTop: welcome && !keys && !help ? 16 : page.pad.paddingTop, flex: 'none', gap: 12 }}>
          <span role="heading" style={{ fontSize: pt(28), fontWeight: 700 }}>Pair with your server</span>
          <div className="row" style={{ gap: 12, flexWrap: 'wrap' }}>
            <span className="muted" style={{ fontSize: pt(15) }}>Device name</span>
            <input className="input" style={{ flex: '1 1 145px', minWidth: 0, textAlign: 'right' }} aria-label="Device name" value={name}
              disabled={busy} onChange={(e) => setName((e.target as HTMLInputElement).value)} enterKeyHint="done"
              onKeyDown={(e) => { if (e.key === 'Enter') One.Keyboard.dismiss() }} />
          </div>
          {help ? (
            <div className="col" style={{ gap: 6, fontSize: pt(15) }}>
              <span>On your server, run</span>
              <span className="accent">{'tdsrv pair --permissions read,\u200bpreview,\u200btrade,\u200bmodify'}</span>
              <span>Scan its QR code or copy the link. The key stays in this iPhone’s Secure Enclave.</span>
            </div>
          ) : null}
          {welcome ? (
            <>
              {scan ? (
                <button type="button" className="btn btnPrimary" style={main} disabled={busy} onClick={() => void scanLink()} data-testid="pair-scan">
                  <Sign name="qrcode.viewfinder" size={17} tone="ink" />Scan the code
                </button>
              ) : null}
              <div className="row" style={{ gap: 10, flexWrap: 'wrap' }}>
                <div style={{ flex: `0 1 ${scale > 1.3 ? 250 : 108}px`, height: scale > 1.3 ? 78 : 36 }}>
                  <iOS.PasteButton
                    testID="pair-paste"
                    style={{ width: '100%', height: '100%' }}
                    swiftStyle={{ controlSize: 'large', buttonBorderShape: 'capsule', tint: '#8F5E07', disabled: busy }}
                    onPaste={(values) => showLink(values[0] ?? '')}
                  />
                </div>
                <button type="button" className="btn" style={quiet} disabled={busy} onClick={() => reset(true)} data-testid="pair-manual">
                  <Sign name="keyboard" size={17} />Type the address
                </button>
              </div>
            </>
          ) : null}
          {manual ? (
            <>
              <div className="field">
                <span className="lbl">Server address</span>
                <input className="input" aria-label="Server address" data-testid="pair-url" placeholder="https://desk.example.com" autoCapitalize="none" autoCorrect="off"
                  value={url} disabled={busy} onChange={(e) => { setUrl((e.target as HTMLInputElement).value); setError(undefined) }}
                  inputMode="url" enterKeyHint="next" onKeyDown={(e) => { if (e.key === 'Enter') codeField.current?.focus() }} />
              </div>
              <div className="field">
                <span className="lbl">One-time code</span>
                <input className="input" aria-label="Pairing code" data-testid="pair-code" placeholder="7KQ2M-9XD4P" autoCapitalize="characters" autoCorrect="off"
                  value={code} disabled={busy} onChange={(e) => { setCode((e.target as HTMLInputElement).value); setError(undefined) }}
                  ref={codeField} enterKeyHint="go" onKeyDown={(e) => { if (e.key === 'Enter') go() }} />
              </div>
            </>
          ) : null}
          {offer ? (
            <div className="col" role="alert" data-testid="pair-offer" style={{ flex: 'none', gap: 6, padding: '12px 0', overflowWrap: 'anywhere' }}>
              <span className="strong" data-testid="pair-offer-address" style={{ fontSize: pt(19) }}>{offer.address}</span>
              {offer.name ? <span className="muted" style={{ fontSize: pt(15) }} data-testid="pair-offer-name">{`The link calls it “${offer.name}”. Anyone can write a name into a link. Go by the address.`}</span> : null}
              <span style={{ fontSize: pt(15) }}>Pair only if that is your own server.</span>
            </div>
          ) : null}
          {manual || offer ? (
            <button type="button" className="btn btnPrimary" style={main} disabled={busy} onClick={go} data-testid="pair-submit">
              {busy ? <Busy /> : null}Pair
            </button>
          ) : null}
          <div ref={result} style={{ minHeight: pt(60), fontSize: pt(15) }}>
            {problem ? <span role="alert" className="down" data-testid="pair-error">{problem}</span> : null}
          </div>
          <button type="button" className="btn btnGhost muted" style={{ minHeight: 44 }} disabled={busy}
            onClick={() => welcome ? setHelp(!help) : reset()} data-testid={welcome ? 'pair-help' : 'pair-offer-forget'}>
            {welcome ? help ? 'Done' : 'Get a pairing code' : manual ? 'Scan or paste instead' : 'Forget this link'}
          </button>
        </div>
      </div>
    </div>
  )
}

/** Said once, after the first pairing of a new install: what an earlier one sent went with it (lib/install.ts). */
export function NewInstallNote({ onDone }: { onDone: () => void }) {
  const server = useStore(conn, (c) => c.pairing?.serverName)
  const page = usePage()
  return (
    <div className="col scroll" style={{ flex: 1, ...page.room }} data-testid="new-install">
      <div className="col" style={{ ...page.pad, flex: '1 0 auto', gap: 18, alignItems: 'center', justifyContent: 'center' }}>
        <span className="accent" style={{ textAlign: 'center' }}>Paired with {server ?? 'your server'}</span>
        <span className="strong" style={{ fontSize: pt(26), textAlign: 'center' }}>
          Earlier orders are not tracked here
        </span>
        <span className="muted" style={{ textAlign: 'center', maxWidth: 420 }}>
          This is a new install. If you had Tasty Desk on this iPhone before, it does not know which orders and cancels you sent from there, or how they ended. Check Orders and Positions.
        </span>
        <button type="button" className="btn btnPrimary" style={{ ...main, minWidth: 240 }} onClick={onDone} data-testid="new-install-done">
          Continue
        </button>
      </div>
    </div>
  )
}

/** Shown once after pairing when the server supports trade keys and this phone has none. */
export function TradeKeySetup({ onSkip }: { onSkip: () => void }) {
  const c = useStore(conn)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(c.tradeKeyError)
  const bio = biometry()
  const page = usePage()
  const perms = c.device?.permissions ?? []
  const may = orderPermissions(perms)
  const prompt = perms.includes('trade') ? (
    <>
      <span className="strong" style={{ fontSize: pt(26), textAlign: 'center' }}>
        {may.place ? 'Confirm every order' : 'Set up the trade key'} with {bio.name}
      </span>
      <span className="muted" style={{ textAlign: 'center', maxWidth: 420 }}>
        This creates a second key in the Secure Enclave that only {bio.name} can use. The server will refuse orders, changes and cancels from this iPhone unless that key signed them.
      </span>
      {!bio.available ? <span className="accent">Set up {bio.name} in iOS Settings first.</span> : null}
      <button
        type="button"
        className="btn btnPrimary"
        style={{ ...main, minWidth: 240 }}
        disabled={busy || !bio.available}
        data-testid="tradekey-enable"
        onClick={async () => {
          setBusy(true)
          setError(undefined)
          try {
            await setUpTradeKey()
            haptic.success()
          } catch (e) {
            setError((e as Error).message)
            haptic.error()
          } finally {
            setBusy(false)
          }
        }}
      >
        {busy ? <Busy /> : null}{may.place ? 'Turn on trading' : 'Turn on the trade key'} with {bio.name}
      </button>
      <button type="button" className="btn btnGhost" style={{ minHeight: 44 }} disabled={busy} onClick={onSkip} data-testid="tradekey-later">
        Later
      </button>
      <div style={{ minHeight: pt(60), textAlign: 'center', fontSize: pt(15) }}>
        {error ? <span className="down" role="alert">{error}</span> : <span className="muted">Trading stays off until you turn it on.</span>}
      </div>
    </>
  ) : (
    <>
      <span style={{ textAlign: 'center', maxWidth: 420 }}>
        {permissionWords(perms)} {may.cancel ? 'Set up the trade key in Settings to confirm orders.' : 'To place orders, pair with a code that includes preview and trade.'}
      </span>
      <button type="button" className="btn btnPrimary" style={{ ...main, minWidth: 240 }} onClick={onSkip} data-testid="tradekey-later">
        Continue
      </button>
    </>
  )
  return (
    <div className="col scroll" style={{ flex: 1, ...page.room }} data-testid="tradekey-setup">
      <div className="col" style={{ ...page.pad, flex: '1 0 auto', gap: 18, alignItems: 'center', justifyContent: 'center' }}>
        <span className="accent" style={{ textAlign: 'center' }}>Paired with {c.pairing?.serverName ?? 'your server'}</span>
        {prompt}
      </div>
    </div>
  )
}

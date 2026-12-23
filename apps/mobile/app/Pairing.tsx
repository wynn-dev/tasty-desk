// First run: pair once with the server (scan the QR from `tdsrv pair`, open
// the link, or paste it), then turn on Face ID / Touch ID order confirmation.
// No password, ever.
import { parsePairingLink } from '@tasty-desk/protocol'
import { One } from 'one'
import { useEffect, useRef, useState } from 'react'
import { conn, pair, setUpTradeKey } from '../lib/conn'
import { biometry } from '../lib/device'
import { haptic } from '../lib/haptics'
import { useKeyboardHeight } from '../lib/keyboard'
import { pairWith } from '../lib/pairForm'
import { useStore } from '../lib/store'
import { pt } from '../lib/textScale'
import { usePage } from './reserve'
import { canScan, scanQr } from './scanQr'
import { useDark } from './theme'

/**
 * iOS hands an opened link to the app twice (the router's /pair route and
 * Linking), and its code works once: both get the same attempt.
 */
let opened: { code: string; attempt: Promise<void> } | undefined
function pairOpened(link: string, name: string): Promise<void> {
  let code: string
  try {
    code = parsePairingLink(link).code
  } catch {
    return pair({ link, name })
  }
  if (opened?.code !== code) opened = { code, attempt: pair({ link, name }) }
  return opened.attempt
}

export function Pairing({ initialLink }: { initialLink?: string }) {
  const [link, setLink] = useState(initialLink ?? '')
  const [manual, setManual] = useState(false)
  const [url, setUrl] = useState('')
  const [code, setCode] = useState('')
  const [name, setName] = useState('iPhone')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const go = (scanned?: string) => {
    // the answer is beneath the keyboard
    One.Keyboard.dismiss()
    return attempt(() => pair(pairWith({ manual, link, url, code, name }, scanned)))
  }

  async function attempt(run: () => Promise<void>) {
    setBusy(true)
    setError(null)
    try {
      await run()
      haptic.success()
    } catch (e) {
      haptic.error()
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  useEffect(() => {
    if (initialLink) {
      setLink(initialLink)
      void attempt(() => pairOpened(initialLink, name))
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialLink])

  const page = usePage()
  const dark = useDark()
  // With the keyboard up the form gets the room above it: Pair stays at its
  // bottom edge and the field being typed in scrolls clear of both.
  const keys = useKeyboardHeight()
  const field = useRef<HTMLElement | null>(null)
  const codeField = useRef<HTMLInputElement | null>(null)
  const showField = () => field.current?.scrollIntoView({ block: 'center' })
  useEffect(() => {
    if (keys) requestAnimationFrame(showField)
  }, [keys])
  const onEnter = (e: { key: string }) => {
    if (e.key === 'Enter') void go()
  }
  return (
    <div className={dark ? 'td' : 'td td-light'} data-testid="pairing" style={{ paddingBottom: keys, boxSizing: 'border-box' }}>
      <div
        className="col scroll"
        style={{ flex: 1, ...page.room }}
        onFocus={(e) => {
          field.current = e.target as HTMLElement
          if (keys) showField()
        }}
      >
      <div className="col" style={{ ...page.pad, gap: 18, maxWidth: 560, alignSelf: 'center', width: '100%', boxSizing: 'border-box' }}>
        <span className="brandMark">Tasty Desk</span>
        <span className="strong" style={{ fontSize: pt(22) }}>
          Pair with your server
        </span>
        <span className="muted" style={{ fontSize: pt(13) }}>
          On the server run <span className="mono accent">{'tdsrv pair --permissions read,\u200bpreview,\u200btrade,\u200bmodify'}</span>, then scan its QR code or paste the link. You pair once; the key never leaves this
          iPhone's Secure Enclave.
        </span>
        {canScan() ? (
          <button
            type="button"
            className="btn btnPrimary"
            style={{ minHeight: 48, flex: 'none' }}
            disabled={busy}
            onClick={async () => {
              const l = await scanQr()
              if (l) {
                setLink(l)
                setManual(false)
                void go(l)
              }
            }}
          >
            Scan the QR code
          </button>
        ) : null}
        {!manual ? (
          <div className="field">
            <span className="lbl">Pairing link</span>
            <input
              className="input"
              data-testid="pair-link"
              aria-label="Pairing link"
              placeholder="tastydesk://pair?…"
              autoCapitalize="none"
              autoCorrect="off"
              value={link}
              onChange={(e) => setLink((e.target as HTMLInputElement).value)}
              enterKeyHint="go"
              onKeyDown={onEnter}
            />
          </div>
        ) : (
          <>
            <div className="field">
              <span className="lbl">Server address</span>
              <input
                className="input"
                aria-label="Server address"
                data-testid="pair-url"
                placeholder="https://desk.example.com"
                autoCapitalize="none"
                autoCorrect="off"
                value={url}
                onChange={(e) => setUrl((e.target as HTMLInputElement).value)}
                inputMode="url"
                enterKeyHint="next"
                onKeyDown={(e) => {
                  if (e.key === 'Enter') codeField.current?.focus()
                }}
              />
            </div>
            <div className="field">
              <span className="lbl">One-time code</span>
              <input
                className="input"
                aria-label="Pairing code"
                data-testid="pair-code"
                placeholder="7KQ2M-9XD4P"
                autoCapitalize="characters"
                autoCorrect="off"
                value={code}
                onChange={(e) => setCode((e.target as HTMLInputElement).value)}
                ref={codeField}
                enterKeyHint="go"
                onKeyDown={onEnter}
              />
            </div>
          </>
        )}
        <div className="field">
          <span className="lbl">Device name (shown in tdsrv devices list)</span>
          <input className="input" aria-label="Device name" value={name} onChange={(e) => setName((e.target as HTMLInputElement).value)} enterKeyHint="go" onKeyDown={onEnter} />
        </div>
        <div className="col" style={{ position: 'sticky', bottom: 0, flex: 'none', gap: 10, paddingTop: 8, paddingBottom: 8, backgroundColor: 'var(--bg)' }}>
          {error ? (
            <span className="down" style={{ fontSize: pt(13) }} data-testid="pair-error">
              {error}
            </span>
          ) : null}
          <button type="button" className="btn btnPrimary" style={{ minHeight: 48, flex: 'none' }} disabled={busy} onClick={() => void go()} data-testid="pair-submit">
            {busy ? 'Pairing…' : 'Pair'}
          </button>
        </div>
        <button type="button" className="btn btnGhost" style={{ flex: 'none' }} onClick={() => setManual((m) => !m)}>
          {manual ? 'Use a pairing link instead' : 'Enter the address and code instead'}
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
        <span className="brandMark" style={{ textAlign: 'center' }}>Paired with {server ?? 'your server'}</span>
        <span className="strong" style={{ fontSize: pt(20), textAlign: 'center' }}>
          Earlier orders are not tracked here
        </span>
        <span className="muted" style={{ textAlign: 'center', maxWidth: 420 }}>
          This is a new install. If you had Tasty Desk on this iPhone before, it does not know which orders and cancels you sent from there, or how they ended. Check Orders and Positions.
        </span>
        <button type="button" className="btn btnPrimary" style={{ minHeight: 48, minWidth: 260 }} onClick={onDone} data-testid="new-install-done">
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
  const bio = biometry()
  const page = usePage()
  return (
    <div className="col scroll" style={{ flex: 1, ...page.room }} data-testid="tradekey-setup">
      <div className="col" style={{ ...page.pad, flex: '1 0 auto', gap: 18, alignItems: 'center', justifyContent: 'center' }}>
      <span className="brandMark" style={{ textAlign: 'center' }}>Paired with {c.pairing?.serverName ?? 'your server'}</span>
      <span className="strong" style={{ fontSize: pt(20), textAlign: 'center' }}>
        Confirm every order with {bio.name}
      </span>
      <span className="muted" style={{ textAlign: 'center', maxWidth: 420 }}>
        This creates a second key in the Secure Enclave that only {bio.name} can use. The server will refuse orders, changes and cancels from this iPhone unless that key signed them.
      </span>
      {c.tradeKeyError ? <span className="down">{c.tradeKeyError}</span> : null}
      {!bio.available ? <span className="bannerWarn">Set up {bio.name} in iOS Settings first.</span> : null}
      <button
        type="button"
        className="btn btnPrimary"
        style={{ minHeight: 48, minWidth: 260 }}
        disabled={busy || !bio.available}
        data-testid="tradekey-enable"
        onClick={async () => {
          setBusy(true)
          try {
            await setUpTradeKey()
            haptic.success()
          } catch {
            haptic.error()
          } finally {
            setBusy(false)
          }
        }}
      >
        Turn on with {bio.name}
      </button>
      <button type="button" className="btn btnGhost" onClick={onSkip} data-testid="tradekey-later">
        Later (trading stays off)
      </button>
      </div>
    </div>
  )
}

// First run: pair once with the server (scan the QR from `tdsrv pair`, open
// the link, or paste it), then turn on Face ID / Touch ID order confirmation.
// No password, ever.
import { parsePairingLink } from '@tasty-desk/protocol'
import { useEffect, useState } from 'react'
import { conn, pair, setUpTradeKey } from '../lib/conn'
import { biometry } from '../lib/device'
import { haptic } from '../lib/haptics'
import { useStore } from '../lib/store'
import { useTopRight } from './reserve'
import { canScan, scanQr } from './scanQr'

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

  const go = (l = link) => attempt(() => pair(manual ? { url, code, name } : { link: l, name }))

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

  const island = useTopRight()
  return (
    <div className="td" data-testid="pairing">
      <div className="col scroll" style={{ flex: 1 }}>
      <div className="col" style={{ paddingLeft: 24, paddingRight: 24, paddingBottom: 24, paddingTop: island ? island.y + island.height + 12 : 60, gap: 18, maxWidth: 560, alignSelf: 'center', width: '100%', boxSizing: 'border-box' }}>
        <span className="brandMark">Tasty Desk</span>
        <span className="strong" style={{ fontSize: 22 }}>
          Pair with your server
        </span>
        <span className="muted" style={{ fontSize: 13 }}>
          On the server run <span className="mono accent">tdsrv pair --permissions read,preview,trade,modify</span>, then scan its QR code or paste the link. You pair once; the key never leaves this
          iPhone's Secure Enclave.
        </span>
        {canScan() ? (
          <button
            type="button"
            className="btn btnPrimary"
            style={{ height: 48 }}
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
              placeholder="tastydesk://pair?url=…&code=…"
              autoCapitalize="none"
              autoCorrect="off"
              value={link}
              onChange={(e) => setLink((e.target as HTMLInputElement).value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && link.trim()) void go()
              }}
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
                placeholder="https://desk.example.com or http://100.x.y.z:7420"
                autoCapitalize="none"
                autoCorrect="off"
                value={url}
                onChange={(e) => setUrl((e.target as HTMLInputElement).value)}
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
              />
            </div>
          </>
        )}
        <div className="field">
          <span className="lbl">Device name (shown in tdsrv devices list)</span>
          <input className="input" aria-label="Device name" value={name} onChange={(e) => setName((e.target as HTMLInputElement).value)} />
        </div>
        {error ? (
          <span className="down" style={{ fontSize: 13 }} data-testid="pair-error">
            {error}
          </span>
        ) : null}
        <button type="button" className="btn btnPrimary" style={{ height: 48 }} disabled={busy} onClick={() => void go()} data-testid="pair-submit">
          {busy ? 'Pairing…' : 'Pair'}
        </button>
        <button type="button" className="btn btnGhost" onClick={() => setManual((m) => !m)}>
          {manual ? 'Use a pairing link instead' : 'Enter the address and code instead'}
        </button>
      </div>
      </div>
    </div>
  )
}

/** Shown once after pairing when the server supports trade keys and this phone has none. */
export function TradeKeySetup({ onSkip }: { onSkip: () => void }) {
  const c = useStore(conn)
  const [busy, setBusy] = useState(false)
  const bio = biometry()
  return (
    <div className="cover" style={{ zIndex: 40, padding: 32 }} data-testid="tradekey-setup">
      <span className="brandMark">Paired with {c.pairing?.serverName ?? 'your server'}</span>
      <span className="strong" style={{ fontSize: 20, textAlign: 'center' }}>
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
        style={{ height: 48, minWidth: 260 }}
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
  )
}

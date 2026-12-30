import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react'
import { priceText } from '@tasty-desk/core/orderWords'
import { parsePrice } from '@tasty-desk/core/typed'
import { alertName } from '@shared/alerts'
import { tickFor } from '@shared/orders'
import type { Instrument, PriceAlert } from '@shared/types'
import { tasty } from '../api'
import { fmtAsOf, fmtExact } from '../format'
import { closeSettings } from '../settingsScreen'
import { useAlerts, useLock } from '../store/app'
import { Box } from '../store/box'
import { useQuote } from '../store/quotes'
import { cleanError, Icon, SymbolInput } from './common'
import { inMenu, type Point } from './ContextMenu'
import { NumberField } from './NumberField'

type On = Pick<Instrument, 'symbol' | 'instrumentType' | 'streamerSymbol' | 'tickSize' | 'tickSizes'>

/** The list is open: beside what was pressed, or where a menu was, and for which symbol. */
const openBox = new Box<{ by: Element | Point | null; on?: On; reached?: boolean } | null>(null)

/** Open the list beside `by`, ready for a price of `on`; pressed there again, it closes. */
export function openAlerts(by: Element | Point | null, on?: On) {
  openBox.set(openBox.get()?.by === by ? null : { by, on })
}

/** From Settings, which closes first: the keys go back to where they were, and from there to the list. */
export function showAlerts() {
  closeSettings()
  setTimeout(() => openBox.set({ by: document.querySelector('.alerts-btn') }))
}

/** After a click on a reached one, in the status bar or on a notification. */
export const showReached = () => openBox.set({ by: document.querySelector('.alerts-btn'), reached: true })

const lastText = (v: number) => fmtExact(Number(v.toFixed(4)))

/** What was typed as a price. Only a future can be at zero or below. */
export function typedPrice(text: string, type: PriceAlert['instrumentType'] | undefined): number | undefined {
  const minus = type === 'Future' && /^\s*[-−]/.test(text)
  const v = parsePrice(minus ? text.replace(/[-−]/, '') : text)
  return v === undefined ? undefined : minus ? -v : v || (type === 'Future' ? v : NaN)
}

/** In the status bar: how many are waiting, and the way to all of them. */
export function AlertsButton() {
  const { alerts } = useAlerts()
  const open = openBox.use()
  const button = useRef<HTMLButtonElement>(null)
  const waiting = alerts.filter((a) => !a.reached).length
  return (
    <button ref={button} className="icon alerts-btn" data-alerts aria-label="Price alerts" aria-expanded={!!open} title={`Price alerts: ${waiting ? `${waiting} waiting` : 'none waiting'}`} onClick={() => openAlerts(button.current)}>
      <Icon name="bell" />
      {waiting > 0 && <b>{waiting}</b>}
    </button>
  )
}

/** Beside a symbol. */
export function AlertOn({ on }: { on: On | undefined }) {
  const button = useRef<HTMLButtonElement>(null)
  return (
    <button ref={button} className="icon" data-alerts aria-label="Price alert" title={on ? `Price alert on ${alertName(on)}` : 'Price alerts'} onClick={() => openAlerts(button.current, on)}>
      <Icon name="bell" />
    </button>
  )
}

const WIDTH = 372
/** room for a new one and a few that wait */
const ROOM = 240
/** Under what was pressed, or over it in the lower half of the window; always whole within it, also where that fills the window. */
function place(by: Element | Point | null): CSSProperties {
  const r = by instanceof Element ? (by.isConnected ? by.getBoundingClientRect() : undefined) : by && new DOMRect(by.x, by.y, 1)
  // the status bar hides its button when it has more to say
  const at = r?.width ? r : { left: innerWidth, top: innerHeight - 26, bottom: innerHeight }
  const left = `clamp(8px, ${Math.round(at.left)}px, calc(100vw - ${WIDTH + 8}px))`
  // This dialog sits beside its button instead of inside the shared modal backdrop.
  const inset = Math.max(8, parseFloat(document.documentElement.style.getPropertyValue('--window-buttons-height')) || 0)
  if (at.top > innerHeight / 2) return { left, bottom: innerHeight - at.top + 5, maxHeight: at.top - 5 - inset }
  const top = Math.max(inset, Math.min(at.bottom + 5, innerHeight - ROOM - 8))
  return { left, top, maxHeight: innerHeight - top - 8 }
}

/** The one list of price alerts. It knows no order and leads to none. */
export function Alerts() {
  const open = openBox.use()
  const locked = useLock()?.locked
  useEffect(() => tasty.on('showAlerts', showReached), [])
  useEffect(() => {
    if (locked) openBox.set(null)
  }, [locked])
  return open && !locked ? <AlertList key={`${open.on?.streamerSymbol}`} open={open} /> : null
}

function AlertList({ open }: { open: NonNullable<ReturnType<typeof openBox.get>> }) {
  const { alerts, locked } = useAlerts()
  const box = useRef<HTMLDivElement>(null)
  const reachedHead = useRef<HTMLDivElement>(null)
  const [err, setErr] = useState<string | null>(null)
  const waiting = alerts.filter((a) => !a.reached).sort((a, b) => b.createdAt - a.createdAt)
  const reached = alerts.filter((a) => a.reached).sort((a, b) => b.reached!.at - a.reached!.at)
  const close = () => openBox.set(null)

  useLayoutEffect(() => {
    const back = document.activeElement as HTMLElement | null
    const el = box.current!
    ;(open.reached ? el : (el.querySelector<HTMLElement>(open.on ? 'input.num' : 'input') ?? el)).focus({ preventScroll: true })
    if (open.reached) reachedHead.current?.scrollIntoView({ block: 'nearest' })
    return () => {
      if (el.contains(document.activeElement) || document.activeElement === document.body) back?.focus({ preventScroll: true })
    }
  }, [])

  useEffect(() => {
    const away = (e: PointerEvent) => {
      const at = e.target as Element
      if (box.current?.contains(at) || at.closest('[data-alerts], .modal') || inMenu(at)) return
      // a price being typed in the list is taken, as when its field is left
      if (box.current?.contains(document.activeElement)) (document.activeElement as HTMLElement).blur()
      close()
    }
    // on the window: also with the focus elsewhere, and for the key deskKeys.ts keeps from sending
    const esc = (e: globalThis.KeyboardEvent) => e.key === 'Escape' && !e.defaultPrevented && close()
    window.addEventListener('pointerdown', away, true)
    window.addEventListener('keydown', esc)
    window.addEventListener('resize', close)
    return () => (window.removeEventListener('pointerdown', away, true), window.removeEventListener('keydown', esc), window.removeEventListener('resize', close))
  }, [])

  const remove = (ids: string[]) => {
    setErr(null)
    // its button goes with it: the keys stay in the list
    box.current?.focus({ preventScroll: true })
    tasty.removeAlerts(ids).catch((e) => setErr(cleanError(e)))
  }

  return (
    <div ref={box} className="alert-list" role="dialog" aria-label="Price alerts" tabIndex={-1} style={place(open.by)}>
      <h2>
        Price alerts
        <button className="icon" aria-label="Close" onClick={close}>
          <Icon name="close" />
        </button>
      </h2>
      {locked ? <p className="alert-note">{locked}</p> : <NewAlert on={open.on} />}
      {err && (
        <div className="error-box" role="alert">
          {err}
        </div>
      )}
      <div className="alert-rows">
        {waiting.map((a) => (
          <Waiting key={a.id} a={a} locked={!!locked} onRemove={() => remove([a.id])} />
        ))}
        {!alerts.length && !locked && <p className="alert-note muted">None yet. On a chart, the bell beside the price axis sets one at that price.</p>}
        {reached.length > 0 && (
          <div className="alert-head" ref={reachedHead}>
            Reached
            <button className="link-btn" disabled={!!locked} onClick={() => remove(reached.map((a) => a.id))}>
              Clear
            </button>
          </div>
        )}
        {reached.map((a) => (
          <div className="alert-row reached" key={a.id} title={a.reached!.price === a.price ? undefined : `The first trade there was at ${priceText(a.reached!.price)}`}>
            <b title={alertName(a)}>{alertName(a)}</b>
            <span className="alert-side">{fmtAsOf(a.reached!.at)}</span>
            <span className="alert-price">{priceText(a.price)}</span>
            <Remove a={a} locked={!!locked} onRemove={() => remove([a.id])} />
          </div>
        ))}
      </div>
    </div>
  )
}

const Remove = ({ a, locked, onRemove }: { a: PriceAlert; locked: boolean; onRemove: () => void }) => (
  <button className="icon" disabled={locked} aria-label={`Remove the alert on ${alertName(a)} at ${priceText(a.price)}`} title="Remove" onClick={onRemove}>
    <Icon name="close" size={10} />
  </button>
)

/** One that waits. Its price is changed in place: Enter, or leaving the field, takes it, and Escape puts it back. */
function Waiting({ a, locked, onRemove }: { a: PriceAlert; locked: boolean; onRemove: () => void }) {
  const last = useQuote(a.streamerSymbol)?.last
  const [text, setText] = useState<string | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const saved = priceText(a.price)
  const price = text === null ? a.price : typedPrice(text, a.instrumentType)
  const bad = price === undefined || Number.isNaN(price)
  useEffect(() => setText(null), [a.price])

  const take = () => {
    if (text === null) return
    if (bad || price === a.price) return setText(null)
    setErr(null)
    tasty.moveAlert(a.id, price).catch((e) => {
      setText(null)
      setErr(cleanError(e))
    })
  }
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Enter' && !bad) take()
    else if (e.key === 'Escape' && text !== null) {
      e.preventDefault()
      setText(null)
    }
  }
  return (
    <>
      <div className="alert-row">
        <b title={alertName(a)}>{alertName(a)}</b>
        <span className="alert-side" title={last === undefined ? undefined : `Last ${lastText(last)}`}>
          {last !== undefined && <span className="muted">{lastText(last)} </span>}
          {a.side === 'above' ? '↑' : '↓'}
        </span>
        <NumberField text={text ?? saved} onText={(t) => (setErr(null), setText(t))} bad={bad} disabled={locked} aria-label={`Alert price of ${alertName(a)}`} title={`Reached at ${saved} or ${a.side}. Type another price to change it.`} onKeyDown={onKey} onBlur={take} />
        <Remove a={a} locked={locked} onRemove={onRemove} />
      </div>
      {err && (
        <div className="error-box" role="alert">
          {err}
        </div>
      )}
    </>
  )
}

function NewAlert({ on: first }: { on?: On }) {
  const [taken, setTaken] = useState(first)
  /** what the symbol box says in place of `taken`, and its symbol once that is known */
  const typed = useRef<{ text: string; inst?: On }>(undefined)
  const [untaken, setUntaken] = useState(false)
  const on = untaken ? undefined : taken
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const form = useRef<HTMLFormElement>(null)
  const last = useQuote(on?.streamerSymbol)?.last
  const price = typedPrice(text, on?.instrumentType)
  const ready = price !== undefined && !Number.isNaN(price)
  const priceBox = () => form.current?.querySelector<HTMLInputElement>('input.num')

  const know = (inst: On | undefined) => {
    setTaken(inst)
    setUntaken(false)
    return inst
  }
  /** The symbol is the one in the box, also when it was left without Enter. */
  const take = async (): Promise<On | undefined> => {
    const mine = typed.current
    if (!mine) return taken
    const said = mine.text.trim()
    if (!said) return know(undefined)
    try {
      mine.inst ??= await tasty.resolve(said)
    } catch (e) {
      if (typed.current === mine) throw e
    }
    if (typed.current !== mine) throw new Error('The symbol was changed. Press Set again.')
    return know(mine.inst)
  }
  const set = async () => {
    if (!ready || busy) return
    setBusy(true)
    setErr(null)
    try {
      const now = await take()
      if (!now) return setErr('Enter a symbol first.')
      await tasty.addAlert({ symbol: now.symbol, instrumentType: now.instrumentType, streamerSymbol: now.streamerSymbol, price })
      setText('')
    } catch (e) {
      setErr(cleanError(e))
    } finally {
      setBusy(false)
      priceBox()?.focus()
    }
  }
  const name = on && alertName(on)
  const words = !on
    ? 'Says so once, when the last trade reaches your price.'
    : last === undefined
      ? `${name} has no last trade yet.`
      : !ready || price === last
        ? `${name} last traded at ${lastText(last)}.`
        : `Says so once, when ${name} trades at ${priceText(price)} or ${price > last ? 'above' : 'below'}. Last ${lastText(last)}.`
  const allHours = on && (on.instrumentType === 'Future' || on.instrumentType === 'Cryptocurrency' || on.instrumentType === 'Future Option')
  return (
    <form
      ref={form}
      className="alert-new"
      onSubmit={(e) => {
        e.preventDefault()
        void set()
      }}
    >
      <div
        className="alert-symbol"
        onBlur={() => {
          const left = typed.current
          void take().catch((e) => typed.current === left && setErr(cleanError(e)))
        }}
        // Enter there takes the symbol, it sets nothing; Escape closes the symbols found first
        onKeyDown={(e) => (e.key === 'Enter' || (e.key === 'Escape' && e.currentTarget.querySelector('.search-hits'))) && e.preventDefault()}
      >
        <SymbolInput
          initial={taken?.symbol ?? ''}
          onText={(text) => {
            typed.current = text === undefined ? undefined : { text }
            setUntaken(text !== undefined)
          }}
          onResolve={(inst) => {
            if (typed.current) typed.current.inst = inst
            setErr(null)
            know(inst)
            priceBox()?.focus()
          }}
        />
      </div>
      <NumberField text={text} onText={(t) => (setErr(null), setText(t))} bad={price !== undefined && !ready} tick={(at) => tickFor(on, at)} from={last} aria-label="Alert price" placeholder="Price" />
      <button type="submit" disabled={!ready || busy}>
        {busy ? 'Setting…' : 'Set'}
      </button>
      <p className={err ? 'alert-words bad' : 'alert-words'} role={err ? 'alert' : undefined}>
        {err ?? words}
        {!err && !allHours && (on ? ' Only trades in regular hours count.' : ' For stocks and options, only trades in regular hours count.')}
      </p>
    </form>
  )
}

import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { shownVersion } from '@shared/cancels'
import { orderResults, type Verdict } from '@shared/results'
import { tasty } from '../api'
import { mayBeOut } from '../orders'
import { dismissAlarm, useAccount, useAlarms, useHeld, useIntents, useLock, useResults, windowVisibleBox } from '../store/app'
import { ActButton } from './ActButton'
import { AskDismiss } from './AskDismiss'
import { cleanError } from './common'

/** as long as the `result-new` animation */
const ARRIVES_MS = 1600
/** Where the bar has this much for it, the newest is on a line of its own; with less, only how many there are. */
const LINE_PX = 320
/** From this width of the window up (the least a desk has) there always is a line: all else in the bar gives way to it. */
const LINE_WINDOW_PX = 720

/** One result, or a server alarm (e.g. that a result could not be saved). */
interface Shown extends Verdict {
  id: string
  at: number
  fadeAt?: number
  /** its account, or that it is an alarm */
  head: string
  about: string
  /** an order that may still be out there: Dismiss asks first */
  asks: boolean
  dismiss: () => Promise<unknown>
}

const worst = (rs: Shown[]): Verdict['kind'] => (rs.some((r) => r.kind === 'bad') ? 'bad' : rs.some((r) => r.kind === 'warn') ? 'warn' : 'ok')

/** Every result there is to say here, newest first. One a ticket or a cancel dialog is showing waits until it no longer does. */
function useShown(): Shown[] {
  const held = useHeld()
  const answers = useResults()
  const locked = useLock()?.locked
  const visible = windowVisibleBox.use()
  // A ticket or cancel dialog can be showing the answer instead of the bar.
  useEffect(() => {
    if (locked || !visible) return
    const ids = answers.filter((r) => r.unseen).map((r) => r.id)
    if (ids.length) tasty.resultsShown(ids)
  }, [answers, locked, visible])
  const results = orderResults(answers, useIntents(), useAccount().orders)
    .filter((r) => !held.some((ids) => ids.some((id) => r.ids.includes(id))))
    .map((r) => ({
      id: r.ids[0],
      at: r.at,
      fadeAt: r.fadeAt,
      kind: r.kind,
      text: r.text,
      brief: r.brief,
      why: r.why,
      head: r.accountNumber,
      about: r.asked,
      asks: !!r.seen?.some(mayBeOut),
      // Every cancel the line stands for, or an earlier one would bring it back after a restart.
      dismiss: () => (r.seen ? Promise.all(r.seen.map((i) => tasty.acknowledgeIntent(i.id, shownVersion(i), i.outcome))) : tasty.dismissResults(r.ids))
    }))
  const alarms = useAlarms().map((a) => ({
    id: `alarm-${a.time}-${a.message}`,
    at: a.time,
    kind: a.level === 'critical' ? ('bad' as const) : ('warn' as const),
    text: a.message,
    // its head says what this is; a message of any length gives way
    brief: '',
    why: a.message,
    head: a.level === 'critical' ? 'ALARM' : 'Warning',
    about: new Date(a.time).toLocaleTimeString([], { hour12: false }),
    asks: false,
    dismiss: async () => dismissAlarm(a)
  }))
  return alarms.length ? [...results, ...alarms].sort((a, b) => b.at - a.at) : results
}

/**
 * What came of every order, change and cancel sent from this app: the one place
 * for it, in the middle of the status bar, so that nothing on the desk moves for
 * it. The newest is on one line; all of them open upward, over the desk. What
 * worked fades; anything else stays until dismissed.
 */
export function OrderResults() {
  const all = useShown()
  const [errs, setErrs] = useState<Record<string, string | undefined>>({})
  /** the unknown one whose Dismiss was pressed */
  const [asking, setAsking] = useState<string>()
  /** since when the list is open: what worked does not fade from it while it is read */
  const [open, setOpen] = useState<number>()
  const [, setNow] = useState(0)
  const now = Date.now()
  const shown = all.filter((r) => r.fadeAt === undefined || r.fadeAt > Math.min(now, open ?? now))
  const fades = shown.flatMap((r) => r.fadeAt ?? [])
  const next = open === undefined && fades.length ? Math.min(...fades) : undefined
  useEffect(() => {
    if (next === undefined) return
    const t = setTimeout(() => setNow(Date.now()), next - Date.now() + 10)
    return () => clearTimeout(t)
  }, [next])

  const root = useRef<HTMLDivElement>(null)
  const [wide, setWide] = useState(true)
  const [desk, setDesk] = useState(true)
  useLayoutEffect(() => {
    const measure = () => {
      setWide(root.current!.clientWidth >= LINE_PX)
      setDesk(window.innerWidth >= LINE_WINDOW_PX)
    }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(root.current!)
    window.addEventListener('resize', measure)
    return () => {
      ro.disconnect()
      window.removeEventListener('resize', measure)
    }
  }, [])

  const none = !shown.length
  useEffect(() => {
    if (none) setOpen(undefined)
  }, [none])
  useEffect(() => {
    if (open === undefined) return
    const close = (e: Event) => {
      const at = e.target as Element
      // the question a Dismiss asks is not beside the list
      if (e instanceof KeyboardEvent ? e.key === 'Escape' : !root.current!.contains(at) && !at.closest('.modal-backdrop')) setOpen(undefined)
    }
    window.addEventListener('pointerdown', close, true)
    window.addEventListener('keydown', close)
    return () => {
      window.removeEventListener('pointerdown', close, true)
      window.removeEventListener('keydown', close)
    }
  }, [open])

  const dismiss = (r: Shown) => {
    const failed = (why?: string) => setErrs((e) => ({ ...e, [r.id]: why }))
    failed()
    void r.dismiss().catch((e) => {
      failed(`Dismiss failed: ${cleanError(e)}`)
      setOpen(Date.now()) // only the list has room to say why
    })
  }
  const ask = shown.find((r) => r.id === asking && r.asks)

  const words = (r: Shown, verdict: ReactNode = r.text) => (
    <>
      <b className={r.brief === '' ? 'outcome' : undefined}>{r.head}</b> <span className="about">{r.about}</span> · <span className="verdict">{verdict}</span>
    </>
  )
  const brief = (r: Shown) => (
    <>
      {r.brief !== '' && <span className="outcome">{r.brief ?? r.text}</span>}
      {r.why && <span className="why">{r.why}</span>}
    </>
  )
  // Another result can take its place while it is pressed: keyed by its own, only the one pressed is dismissed.
  const button = (r: Shown) =>
    r.kind !== 'ok' && (
      <ActButton key={r.id} className="small ghost" terms={`${r.about} ${r.text}`} onAct={() => (r.asks ? setAsking(r.id) : dismiss(r))}>
        Dismiss
      </ActButton>
    )
  const newest = shown[0]
  // What comes while the window is open draws the eye, once. It may have been asked long ago.
  const key = newest && `${newest.id} ${newest.kind}`
  const seen = useRef<Set<string>>(null)
  seen.current ??= new Set(shown.map((r) => `${r.id} ${r.kind}`))
  useEffect(() => {
    if (!key) return
    const t = setTimeout(() => seen.current!.add(key), ARRIVES_MS)
    return () => clearTimeout(t)
  }, [key])
  const line = newest && (wide || desk) && open === undefined
  const count = `${shown.length} result${shown.length === 1 ? '' : 's'}`
  const toggle = () => setOpen(open === undefined ? Date.now() : undefined)
  const more = shown.slice(1)

  return (
    <div className={`order-results${none ? '' : ' some'}${wide ? ' wide' : ''}`} ref={root}>
      {open !== undefined && !none && (
        <div className="results-list" role="group" aria-label="Order results">
          {shown.map((r) => (
            <div key={r.id} className={`result result-${r.kind}`} data-intent={r.id}>
              <span className="words">
                {words(r)}
                {errs[r.id] && <span className="down"> · {errs[r.id]}</span>}
              </span>
              {button(r)}
            </div>
          ))}
        </div>
      )}
      <div className={`results-bar${none ? '' : ` result-${worst(shown)}`}`} role="status">
        {line && (
          <div key={newest.id} className={`result result-${newest.kind}${seen.current.has(key) ? '' : ' new'}`} data-intent={newest.id}>
            <button className="words" title={`${newest.head} ${newest.about} · ${newest.text}`} onClick={toggle}>
              {words(newest, brief(newest))}
            </button>
            {button(newest)}
          </div>
        )}
        {!none && !(line && !more.length) && (
          <button key="more" className={`results-more result-${line ? worst(more) : worst(shown)}`} aria-expanded={open !== undefined} onClick={toggle}>
            <span className="verdict">{line ? `${more.length} more` : shown.length === 1 && newest.kind === 'ok' ? newest.text : count}</span>
            {!line && !(shown.length === 1 && newest.kind === 'ok') && <span className="act"> · {open === undefined ? 'Show' : 'Hide'}</span>}
            <i className={open === undefined ? 'up' : ''} />
          </button>
        )}
      </div>
      {ask && (
        <AskDismiss
          terms={ask.about}
          onConfirm={() => {
            setAsking(undefined)
            dismiss(ask)
          }}
          onCancel={() => setAsking(undefined)}
        >
          <b>{ask.head}</b> {ask.about}
        </AskDismiss>
      )}
    </div>
  )
}

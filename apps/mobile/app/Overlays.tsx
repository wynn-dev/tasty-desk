// The lock cover (Face ID / Touch ID, never a password) and the agent
// approval sheet (pushed by the server; approve is signed with the trade key).
//
// On iOS the cover lies beneath the lock window, which hides the sheets too
// (lib/lock.ts): it is there from the first frame, before that window is up.
import type { AgentApproval, OrderIntent } from '@tasty-desk/core/types'
import * as UI from 'one/ui'
import { useEffect, useMemo, useRef, useState } from 'react'
import mark from '../assets/splash.png'
import { openSheets, type OpenSheet } from '../lib/answers'
import { aside, setAside, toShow } from '../lib/approvals'
import { conn } from '../lib/conn'
import { approvals } from '../lib/data'
import { biometry } from '../lib/device'
import { tradeKeyReason } from '../lib/gate'
import { haptic } from '../lib/haptics'
import { intents } from '../lib/intents'
import { clearIn, panesIn, PANES, sheetRoom } from '../lib/layout'
import { lock, unlock } from '../lib/lock'
import { LockWindow } from '../lib/lockWindow'
import { answerApproval, approvalReview, approvalWords } from '../lib/orders'
import { useStore } from '../lib/store'
import { plainWords, type ShownEnv } from '../lib/ticket'
import { pt, useTextScale } from '../lib/textScale'
import { ActButton, usePress } from './ActButton'
import { EnvTag } from './bits'
import { CannotApprove } from './CannotApprove'
import { ApprovalChart } from './ApprovalChart'
import { ApprovalDetails, useApprovalMarket } from './ApprovalDetails'
import { SheetBody } from './SheetBody'
import { windowShape } from './reserve'
import { useVisible } from './visible'

export function LockCover() {
  const s = useStore(lock)
  const bio = biometry()
  if (!s.locked) return null
  return (
    <div className="cover" data-testid="lock-cover" style={{ zIndex: 50 }}>
      <img src={mark} alt="" style={{ width: 64, height: 60 }} />
      <span className="strong" role="heading" style={{ fontSize: pt(22), textAlign: 'center' }}>Tasty Desk is locked</span>
      <button type="button" className="btn btnPrimary" style={{ minHeight: 50, minWidth: 180, fontSize: pt(17) }} disabled={s.prompting} onClick={() => void unlock()} data-testid="unlock">
        {s.prompting ? `${bio.name}…` : s.message ? 'Try again' : 'Unlock'}
      </button>
      {s.message ? <span className="down" style={{ fontSize: pt(15), maxWidth: '90%', textAlign: 'center' }}>{s.message}</span> : null}
    </div>
  )
}

export function ApprovalSheet() {
  const all = useStore(approvals)
  const away = useStore(aside)
  const list = toShow(all, away, useStore(conn, (c) => !tradeKeyReason(c)))
  // stays open beneath the lock screen: closing it would answer it
  // keyed by request: a tap meant for one request can never answer the next
  return list.length ? <Approval key={list[0].id} a={list[0]} more={list.length - 1} /> : null
}

const ENVS: Record<string, ShownEnv> = { LIVE: 'production', SANDBOX: 'sandbox', SIMULATOR: 'mock' }

function Approval({ a, more }: { a: AgentApproval; more: number }) {
  const answering = useRef(false)
  const sheet = useRef<OpenSheet>({ over: true }).current
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    haptic.warn()
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [])
  const connection = useStore(conn)
  const cannot = tradeKeyReason(connection)
  const offline = connection.state !== 'ready'
  const readOnly = connection.status?.readOnly
  const shape = useStore(windowShape)
  const height = Math.min(shape ? sheetRoom(shape) : 660, Math.round(408 * useTextScale()))
  // The request does not carry the review's warnings; the stored intent does.
  // Nothing is approved before they are on screen.
  const known = useStore(intents, (l) => l.find((i) => i.id === a.intentId))
  const [loaded, setLoaded] = useState<OrderIntent>()
  const intent = known ?? loaded
  const market = useApprovalMarket(intent)
  const missing = !!a.intentId && !intent
  useEffect(() => {
    if (missing) approvalReview(a.intentId!).then(setLoaded, (e: Error) => setError(`Its warnings could not be loaded, so it cannot be approved here: ${e.message}`))
  }, [missing, a.intentId])
  const left = Math.max(0, Math.round((a.expiresAt - now) / 1000))
  const noApprove = missing || left === 0 || !!cannot || offline || readOnly
  const respond = async (approved: boolean) => {
    if (answering.current) return
    answering.current = true
    setBusy(true)
    setError(null)
    try {
      await answerApproval(a, approved, intent)
      if (approved) haptic.success()
      approvals.set((l) => l.filter((x) => x.id !== a.id))
    } catch (e) {
      setError((e as Error).message)
      setBusy(false)
      answering.current = false
    }
  }
  // A native sheet is above any panel. Present another sheet over it until
  // it closes. In either place SheetBody covers everything beneath the request.
  const aboveSheet = useStore(openSheets, (list) => list.some((s) => s !== sheet))
  const panel = useMemo(
    () => shape && !aboveSheet ? panesIn(shape, 'chart', { ticket: true, full: false, sizes: PANES, insets: shape.insets }).ticket : undefined,
    [shape, aboveSheet]
  )
  const chart = shape && !aboveSheet ? <ApprovalChart shape={shape} height={height} panel={panel} instrument={market.instrument} /> : null
  // A turn or fold starts a new second for both a tap and a swipe.
  const layout = shape && [shape.width, shape.height, shape.hinge?.status, shape.segments.length].join('/')
  const terms = [layout, panel ? 'panel' : 'sheet', a.id, a.accountNumber, a.env, a.title, ...a.lines, ...(intent?.warnings.map((w) => w.message) ?? [])].join('\n')
  // a tap beside it, or a swipe, rejects: that too takes a request that was seen
  const { rule: dismiss, ready } = usePress(terms, useVisible(sheet) && !busy && !offline)
  const dismissed = async () => {
    const at = performance.now()
    // it ends here, but counts from when the finger went down; not known: it does not count
    const age = await LockWindow?.touchAge()
    if (age !== undefined && dismiss.counts(at - age)) void respond(false)
  }
  // Nor can it be swiped away before that. iOS drops a sheet that is flicked while
  // it still comes up without a word, and the request would wait unseen. One hands
  // this to the native sheet, but its type does not list it.
  const hold = { interactiveDismissDisabled: !ready } as object
  const review = (
    <div className="col scroll grow" style={{ padding: '26px 18px 22px', gap: 12 }}>
      <div className="row" style={{ gap: 8, flexWrap: 'wrap', flex: 'none' }}>
        <span className="accent strong" role="heading" style={{ fontSize: pt(15) }}>Desk agent asks</span>
        <EnvTag env={ENVS[a.env] ?? 'unknown'} />
        <span className="grow" />
        {more ? <span className="muted">1 of {more + 1}</span> : null}
        <span className="muted" style={{ fontSize: pt(14) }}>{left}s left</span>
      </div>
      {offline || readOnly ? <span className="accent">{offline ? 'Offline' : 'Read only'}</span> : null}
      {cannot ? <CannotApprove id={a.id} why={cannot} /> : null}
      <ApprovalDetails a={a} intent={intent} market={market} />
      {missing && !error ? (
        <div className="col" role="status" aria-label="Loading warnings" style={{ flex: 'none', gap: 8 }}>
          {[85, 57].map((w) => <div key={w} style={{ width: `${w}%`, height: pt(15), backgroundColor: 'var(--quiet)', borderRadius: 6 }} />)}
        </div>
      ) : null}
      {error ? <span role="alert" className="down" style={{ fontSize: pt(15) }}>{plainWords(error)}</span> : null}
      <div className="row" style={{ gap: 10, flex: 'none', flexWrap: 'wrap', marginTop: 'auto', alignItems: 'stretch' }}>
        <ActButton terms={terms} className="btn" style={{ flex: `1 1 ${pt(74)}`, minHeight: 54, borderRadius: 42, padding: 8 }} disabled={busy || offline} onAct={() => void respond(false)} data-testid="approval-reject">
          Reject
        </ActButton>
        <ActButton terms={terms} className="btn btnPrimary" style={{ flex: `3 1 ${pt(185)}`, fontSize: pt(17), minHeight: 54, padding: 8, borderRadius: 42 }} disabled={busy || noApprove} onAct={() => void respond(true)} aria-label={`${approvalWords(a)} · ${biometry().name}`} data-testid="approval-approve">
          Approve with {biometry().name}
        </ActButton>
      </div>
    </div>
  )
  if (panel && shape) {
    const clear = clearIn(panel, shape, shape.insets)
    return (
      <>
        {chart}
        <UI.Glass
          className="ticketPanel"
          style={{
            backgroundColor: 'transparent',
            borderRadius: 28,
            position: 'absolute',
            top: panel.y + clear.top,
            left: panel.x + clear.left,
            width: panel.width - clear.left - clear.right,
            height: panel.height - clear.top - clear.bottom
          }}
        >
          <SheetBody sheet={sheet} tall style={{ backgroundColor: 'transparent' }} testID="approval-panel">
            {review}
          </SheetBody>
        </UI.Glass>
      </>
    )
  }
  return (
    <>
      {chart}
      <UI.Sheet.Root open snapPoints={[height]} onOpenChange={(o) => !o && !busy && !offline && (cannot ? setAside(a.id) : void dismissed())}>
        <UI.Sheet.Viewport nativeSheet={hold}>
          <UI.Sheet.Popup>
            <SheetBody sheet={sheet} testID="approval-sheet" tall style={{ flex: 'none', height: `calc(${height}px + env(safe-area-inset-bottom, 0px))`, backgroundColor: aboveSheet ? 'var(--raised)' : 'transparent' }}>
              {review}
            </SheetBody>
          </UI.Sheet.Popup>
        </UI.Sheet.Viewport>
      </UI.Sheet.Root>
    </>
  )
}

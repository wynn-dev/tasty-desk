import { useEffect, useLayoutEffect, useState } from 'react'
import { approvalTerms } from '@shared/terms'
import type { AgentApproval } from '@shared/types'
import { tasty } from '../api'
import { useLock } from '../store/app'
import { ActButton } from './ActButton'
import { cleanError } from './common'
import { Modal, settleFocus } from './Modal'

const ENV_CLASS: Record<string, string> = { LIVE: 'production', SANDBOX: 'sandbox', SIMULATOR: 'mock' }

/** The keyboard and mouse must be quiet this long before an approval that just appeared can be answered. */
const QUIET_MS = 500

/** In-app approval for agent orders, one at a time. The server rejects on its own after 60 s. */
export function AgentApprovalPrompt() {
  const [queue, setQueue] = useState<AgentApproval[]>([])
  const locked = !!useLock()?.locked

  useEffect(() => {
    const off1 = tasty.on('agentApproval', (a) => setQueue((q) => [...q, a]))
    const off2 = tasty.on('agentApprovalDone', (id) => setQueue((q) => q.filter((x) => x.id !== id)))
    return () => {
      off1()
      off2()
    }
  }, [])

  const current = queue[0]
  if (!current || locked) return null
  // One card per request (the key): its buttons, their state and the focus never carry over to the next one.
  return <ApprovalCard key={current.id} request={current} waiting={queue.length - 1} onAnswered={() => setQueue((q) => q.filter((x) => x.id !== current.id))} />
}

function ApprovalCard({ request, waiting, onAnswered }: { request: AgentApproval; waiting: number; onAnswered: () => void }) {
  const [now, setNow] = useState(Date.now())
  const [ready, setReady] = useState(false)
  const [answering, setAnswering] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 500)
    return () => clearInterval(t)
  }, [])

  // It opens unasked, maybe in the middle of a keypress or a double click meant
  // for something else: its buttons take nothing until the hands are still.
  useEffect(() => {
    if (ready) return
    let t = 0
    const wait = () => {
      clearTimeout(t)
      t = window.setTimeout(() => setReady(true), QUIET_MS)
    }
    wait()
    const events = ['keydown', 'pointerdown'] as const
    for (const e of events) window.addEventListener(e, wait, true)
    return () => {
      clearTimeout(t)
      for (const e of events) window.removeEventListener(e, wait, true)
    }
  }, [ready])

  const open = ready && !answering
  useLayoutEffect(() => {
    if (open) settleFocus()
  }, [open])

  const reject = () => {
    onAnswered()
    void tasty.respondApproval(request.id, false)
  }
  const approve = async (terms: string) => {
    setAnswering(true)
    setErr(null)
    try {
      await tasty.respondApproval(request.id, true, terms)
      onAnswered()
    } catch (e) {
      setErr(cleanError(e))
      setAnswering(false)
    }
  }
  const left = Math.min(60, Math.max(0, Math.ceil((request.expiresAt - now) / 1000)))
  return (
    <Modal className="approval" label="Approve agent action" alert rank={1} onEscape={open ? reject : undefined}>
      <div className="approval-head">
        <h2>{request.title}</h2>
        <span className={`badge approval-env env-${ENV_CLASS[request.env] ?? 'mock'}`}>{request.env}</span>
      </div>
      <ul className="approval-lines">
        {request.lines.map((l, i) => (
          <li key={i}>{l}</li>
        ))}
      </ul>
      {err && <p className="error-box">{err}</p>}
      <p className="muted">Rejected automatically in {left} s.</p>
      <div className="modal-actions" inert={!ready}>
        {waiting > 0 && <span className="muted">{waiting} more waiting</span>}
        <span className="spacer" />
        <button className="danger" data-safe disabled={answering} onClick={reject}>
          Reject
        </button>
        <ActButton className="primary" disabled={answering} terms={approvalTerms(request)} onAct={(terms) => void approve(terms)}>
          {answering ? 'Waiting…' : 'Approve'}
        </ActButton>
      </div>
    </Modal>
  )
}

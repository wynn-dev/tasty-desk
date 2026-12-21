import { useEffect, useState } from 'react'
import type { AgentApproval } from '@shared/types'
import { tasty } from '../api'

const ENV_CLASS: Record<string, string> = { LIVE: 'production', SANDBOX: 'sandbox', SIMULATOR: 'mock' }

/** In-app approval for agent orders. Main rejects on its own after 60 s. */
export function AgentApprovalPrompt() {
  const [queue, setQueue] = useState<AgentApproval[]>([])
  const [now, setNow] = useState(Date.now())

  useEffect(() => {
    const off1 = tasty.on('agentApproval', (a) => setQueue((q) => [...q, a]))
    const off2 = tasty.on('agentApprovalDone', (id) => setQueue((q) => q.filter((x) => x.id !== id)))
    return () => {
      off1()
      off2()
    }
  }, [])

  const current = queue[0]
  useEffect(() => {
    if (!current) return
    setNow(Date.now())
    const t = setInterval(() => setNow(Date.now()), 500)
    return () => clearInterval(t)
  }, [current])

  if (!current) return null
  const answer = (ok: boolean) => {
    setQueue((q) => q.filter((x) => x.id !== current.id))
    void tasty.respondApproval(current.id, ok)
  }
  const left = Math.min(60, Math.max(0,Math.ceil((current.expiresAt - now) / 1000)))
  return (
    <div className="modal-backdrop approval-backdrop">
      <div className="modal approval" role="alertdialog" aria-label="Approve agent action">
        <div className="approval-head">
          <h2>{current.title}</h2>
          <span className={`badge approval-env env-${ENV_CLASS[current.env] ?? 'mock'}`}>{current.env}</span>
        </div>
        <ul className="approval-lines">
          {current.lines.map((l, i) => (
            <li key={i}>{l}</li>
          ))}
        </ul>
        <p className="muted">Rejected automatically in {left} s.</p>
        <div className="modal-actions">
          {queue.length > 1 && <span className="muted">{queue.length - 1} more waiting</span>}
          <span className="spacer" />
          <button className="danger" onClick={() => answer(false)}>
            Reject
          </button>
          <button className="primary" onClick={() => answer(true)}>
            Approve
          </button>
        </div>
      </div>
    </div>
  )
}

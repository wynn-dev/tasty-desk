import type { AgentApproval, DevicePermission } from '@tasty-desk/core/types'
import { lacks } from './auth'
import type { ApprovalAsk } from './mcp/tools'

/** A connected, authenticated device that might be asked to approve. */
export interface ApprovalTarget {
  readonly connId: number
  readonly deviceId: string
  permissions(): readonly DevicePermission[]
  push(name: 'approval', data: AgentApproval): void
  push(name: 'approvalDone', data: { id: string }): void
}

export interface ApprovalDecision {
  approved: boolean
  approvalId: string
  /** the device that approved (only when approved) */
  deviceId?: string
  /** the trade key that signed the approval, if it was signed */
  tradeKey?: string
}

interface Pending {
  req: AgentApproval
  permission: ApprovalAsk['permission']
  asked: Map<number, ApprovalTarget>
  resolve(d: ApprovalDecision): void
  cleanup(): void
}

export const APPROVAL_TIMEOUT_MS = 60_000
/** Requests an agent may have waiting on the owner's devices at once: each covers the app until it is answered. */
export const MAX_OPEN_APPROVALS = 3

const mayAnswer = (t: ApprovalTarget, need: ApprovalAsk['permission']) => !lacks(t.permissions(), `approve:${need}`)

/**
 * Agent actions wait here for the owner. Each request is pushed to every
 * connected device holding the needed permission (trade to place, modify to
 * change or cancel); the first answer wins. No device online, timeout, every
 * asked device disconnecting, or the agent going away all mean "rejected".
 */
export class ApprovalBroker {
  private pending = new Map<string, Pending>()

  constructor(
    private targets: () => ApprovalTarget[],
    private onDecision?: (req: AgentApproval, outcome: 'approved' | 'rejected' | 'expired' | 'no-device', deviceId?: string) => void,
    private timeoutMs = APPROVAL_TIMEOUT_MS
  ) {}

  /**
   * Ask the owner. The request names the exact intent (id, account,
   * operation); the decision says which device approved, so the engine can
   * re-check that device right before sending.
   */
  request(ask: ApprovalAsk, envLabel: string, signal?: AbortSignal): Promise<ApprovalDecision> {
    const asked = this.targets().filter((t) => mayAnswer(t, ask.permission))
    const req: AgentApproval = {
      id: crypto.randomUUID(),
      title: ask.title,
      lines: ask.lines,
      env: envLabel,
      expiresAt: Date.now() + this.timeoutMs,
      intentId: ask.intentId,
      accountNumber: ask.accountNumber,
      operation: ask.operation as AgentApproval['operation'],
      targetOrderId: ask.targetOrderId,
      targetComplexOrderId: ask.targetComplexOrderId,
      request: ask.request
    }
    if (!asked.length) {
      this.record(req, 'no-device')
      return Promise.resolve({ approved: false, approvalId: req.id })
    }
    return new Promise<ApprovalDecision>((resolve) => {
      const timer = setTimeout(() => this.finish(req.id, false, 'expired'), this.timeoutMs)
      const onAbort = () => this.finish(req.id, false, 'rejected')
      const p: Pending = {
        req,
        permission: ask.permission,
        asked: new Map(asked.map((t) => [t.connId, t])),
        resolve,
        cleanup: () => {
          clearTimeout(timer)
          signal?.removeEventListener('abort', onAbort)
        }
      }
      this.pending.set(req.id, p)
      if (signal?.aborted) return onAbort()
      signal?.addEventListener('abort', onAbort)
      for (const t of asked) t.push('approval', req)
    })
  }

  /** A device answers, signed with `tradeKey` if it needs one. Only devices that were asked and still hold the permission count. */
  respond(t: ApprovalTarget, id: string, approved: boolean, tradeKey?: string): void {
    const p = this.pending.get(id)
    if (!p) throw new Error('This approval is no longer pending')
    if (!p.asked.has(t.connId) || !mayAnswer(t, p.permission))
      throw new Error(`Approving this needs the ${p.permission} permission`)
    // The timer can run late (a busy or suspended process); the deadline cannot.
    if (Date.now() >= p.req.expiresAt) {
      this.finish(id, false, 'expired')
      throw new Error('This approval has expired; nothing was sent')
    }
    if (!this.finish(id, approved, approved ? 'approved' : 'rejected', t.deviceId, tradeKey) && approved)
      throw new Error('This approval could not be recorded, so it counts as rejected; nothing was sent')
  }

  /** The request as it was shown, while it waits (a trade-key signature is checked against it). */
  pendingRequest(id: string): AgentApproval | undefined {
    return this.pending.get(id)?.req
  }

  /** A newly connected device with the permission also gets open requests. */
  attach(t: ApprovalTarget) {
    for (const p of this.pending.values()) {
      if (p.asked.has(t.connId) || !mayAnswer(t, p.permission)) continue
      p.asked.set(t.connId, t)
      t.push('approval', p.req)
    }
  }

  /** A connected device's permissions changed. Requests it may still answer stay open. */
  update(t: ApprovalTarget) {
    this.drop(t, (p) => !mayAnswer(t, p.permission))
    this.attach(t)
  }

  /** A device disconnected. */
  detach(t: ApprovalTarget) {
    this.drop(t, () => true)
  }

  private drop(t: ApprovalTarget, from: (p: Pending) => boolean) {
    for (const [id, p] of this.pending) {
      if (!from(p) || !p.asked.delete(t.connId)) continue
      if (!p.asked.size) this.finish(id, false, 'rejected')
    }
  }

  rejectAll() {
    for (const id of [...this.pending.keys()]) this.finish(id, false, 'rejected')
  }

  get size() {
    return this.pending.size
  }

  /** Write the decision to the audit log. A failure is logged and never holds up the waiting call. */
  private record(...decision: Parameters<NonNullable<ApprovalBroker['onDecision']>>): boolean {
    try {
      this.onDecision?.(...decision)
      return true
    } catch (e) {
      console.error(`[approvals] could not record that ${decision[0].id} was ${decision[1]}: ${(e as Error).message}`)
      return false
    }
  }

  /** Settles the waiting call, always. An approval that cannot be recorded counts as rejected. Was it recorded? */
  private finish(id: string, ok: boolean, outcome: 'approved' | 'rejected' | 'expired', deviceId?: string, tradeKey?: string): boolean {
    const p = this.pending.get(id)
    if (!p) return false
    this.pending.delete(id)
    p.cleanup()
    const recorded = this.record(p.req, outcome, deviceId)
    const approved = ok && recorded
    p.resolve({ approved, approvalId: id, deviceId: approved ? deviceId : undefined, tradeKey: approved ? tradeKey : undefined })
    for (const t of p.asked.values()) t.push('approvalDone', { id })
    return recorded
  }
}

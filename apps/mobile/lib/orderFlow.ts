// Runs one order action through its state machine: review (stored on the
// server), one signed send, then whatever the server reports. Never resends.
import type { OrderIntent } from '@tasty-desk/core/types'
import { ERR, RpcError, type PreviewParams } from '@tasty-desk/protocol'
import { createStore, type Store } from './store'
import { canSend, step, type FlowEvent, type Phase } from './ticketMachine'

export interface OrderApi {
  preview(p: PreviewParams): Promise<OrderIntent>
  /** sign exactly this intent (Face ID / Touch ID showing `prompt`) and send it once */
  submit(i: OrderIntent, prompt: string): Promise<OrderIntent>
  get(id: string): Promise<OrderIntent>
}

export interface IntentSink {
  put(i: OrderIntent): void
  /** sent, and the answer was lost */
  lost(i: OrderIntent): void
}

export interface OrderFlow {
  phase: Store<Phase>
  /** the order changed (or a new one starts): drop the review */
  edit(): void
  /** `label` puts the stored intent into words; those words are shown and signed */
  review(params: PreviewParams, label: (i: OrderIntent) => string): Promise<void>
  /** the review could not even be asked for */
  fail(messages: string[]): void
  send(): Promise<void>
  /** the server reported an intent */
  note(i: OrderIntent): void
}

/** Errors after which the request may have reached the server. */
const LOST: ReadonlySet<string> = new Set([ERR.connectionLost, ERR.timeout, ERR.internal])
export const isLostAnswer = (e: unknown): boolean => e instanceof RpcError && LOST.has(e.code)

const RECHECK_MS = 5000

export function createOrderFlow(api: OrderApi, sink: IntentSink): OrderFlow {
  const phase = createStore<Phase>({ kind: 'editing' })
  const dispatch = (e: FlowEvent) => phase.set((p) => step(p, e))
  let seq = 0
  let sending = false
  let expiry: ReturnType<typeof setInterval> | undefined

  /**
   * Ask what became of a send whose answer was lost, until the server knows.
   * It ends by itself: an intent that never arrived expires on the server.
   */
  async function ask(id: string) {
    try {
      const i = await api.get(id)
      sink.put(i)
      dispatch({ type: 'intent', intent: i })
      if (i.outcome !== 'reviewed') return
    } catch (e) {
      if (e instanceof RpcError && e.code === ERR.notFound) return
    }
    setTimeout(() => void ask(id), RECHECK_MS)
  }

  const start = () => {
    clearInterval(expiry)
    const n = ++seq
    dispatch({ type: 'review', seq: n })
    return n
  }

  return {
    phase,
    edit: () => dispatch({ type: 'edit' }),
    fail: (messages) => dispatch({ type: 'reviewFailed', seq: start(), messages }),
    note: (i) => dispatch({ type: 'intent', intent: i }),
    async review(params, label) {
      if (sending) return
      const n = start()
      try {
        const i = await api.preview(params)
        if (i.accountNumber !== params.accountNumber) throw new Error('The server reviewed this order for another account. Nothing was sent.')
        dispatch({ type: 'reviewed', seq: n, intent: i, label: label(i) })
        // The server's lifetime for a review, on this phone's clock. Checked every
        // second: a single long timer stands still while iOS suspends the app.
        const until = Date.now() + i.expiresAt - i.createdAt
        if (n === seq)
          expiry = setInterval(() => {
            if (Date.now() < until) return
            clearInterval(expiry)
            dispatch({ type: 'expired', id: i.id })
          }, 1000)
      } catch (e) {
        dispatch({ type: 'reviewFailed', seq: n, messages: [(e as Error).message] })
      }
    },
    async send() {
      const p = phase.get()
      if (sending || !canSend(p)) return
      sending = true
      dispatch({ type: 'send' })
      try {
        const i = await api.submit(p.intent, `${p.label} · account ${tail(p.intent.accountNumber)}`)
        sink.put(i)
        dispatch({ type: 'answered', intent: i })
      } catch (e) {
        const message = (e as Error)?.message ?? String(e)
        if (isLostAnswer(e)) {
          sink.lost(p.intent)
          dispatch({ type: 'lost', note: message })
          void ask(p.intent.id)
        } else dispatch({ type: 'notSent', note: message })
      } finally {
        sending = false
      }
    }
  }
}

/** An account as shown on small screens: …0001 */
export const tail = (account: string) => `…${account.slice(-4)}`

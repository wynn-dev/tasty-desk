// Runs one order action through its state machine: review (stored on the
// server), one signed send, then whatever the server reports. Never resends.
import type { OrderIntent } from '@tasty-desk/core/types'
import { ERR, RpcError, type PreviewParams } from '@tasty-desk/protocol'
import { saysOutcome } from './intents'
import { createStore, type Store } from './store'
import { canSend, step, type FlowEvent, type Phase } from './ticketMachine'

/** `P`: what a review asks the server for. */
export interface OrderApi<P> {
  preview(p: P): Promise<OrderIntent>
  /** sign exactly this intent (Face ID / Touch ID showing `prompt`) and send it once */
  submit(i: OrderIntent, prompt: string): Promise<OrderIntent>
  get(id: string): Promise<OrderIntent>
}

export interface IntentSink {
  put(i: OrderIntent): void
  /** sent, and the answer was lost */
  lost(i: OrderIntent): void
  /** the server asked about a lost send does not know it */
  notFound(): void
}

export interface OrderFlow<P> {
  phase: Store<Phase>
  /** the order changed (or a new one starts): drop the review */
  edit(): void
  /** `label` puts the stored intent into words; those words are shown and signed. `note`: why the last try did not go out, said with this review */
  review(params: P, label: (i: OrderIntent) => string, note?: string): Promise<void>
  /** the review could not even be asked for */
  fail(messages: string[]): void
  /** what came of it; undefined: nothing to send, or the phone left the server meanwhile */
  send(): Promise<Phase | undefined>
  /** the server reported an intent */
  note(i: OrderIntent): void
  /** the phone left the server this is about: start empty, and drop every answer still to come from there. A send in flight is only let go here: it was sent */
  leave(): void
}

/** Errors after which the request may have reached the server. */
const LOST: ReadonlySet<string> = new Set([ERR.connectionLost, ERR.timeout, ERR.internal])
export const isLostAnswer = (e: unknown): boolean => e instanceof RpcError && LOST.has(e.code)

const RECHECK_MS = 5000

export function createOrderFlow<P extends { accountNumber: string } = PreviewParams>(api: OrderApi<P>, sink: IntentSink): OrderFlow<P> {
  const phase = createStore<Phase>({ kind: 'editing' })
  const dispatch = (e: FlowEvent) => phase.set((p) => step(p, e))
  let seq = 0
  let sending = false
  /** counts the servers left */
  let left = 0
  let until = 0
  let expiry: ReturnType<typeof setTimeout> | undefined

  // Recheck the clock at least once a second since iOS can suspend timers.
  function checkExpiry(id: string) {
    const p = phase.get()
    if (!canSend(p) || p.intent.id !== id) return
    const left = until - Date.now()
    if (left <= 0) dispatch({ type: 'expired', id })
    else expiry = setTimeout(() => checkExpiry(id), Math.min(left, 1000))
  }

  /**
   * Ask what became of a send whose answer was lost, until the server knows.
   * It ends by itself: an intent that never arrived expires on the server.
   */
  async function ask(id: string, at: number) {
    if (at !== left) return
    try {
      const i = await api.get(id)
      if (at !== left) return
      sink.put(i)
      dispatch({ type: 'intent', intent: i })
      if (i.outcome !== 'reviewed' && saysOutcome(i)) return
    } catch (e) {
      if (at !== left) return
      if (e instanceof RpcError && e.code === ERR.notFound) return sink.notFound()
    }
    setTimeout(() => void ask(id, at), RECHECK_MS)
  }

  const start = (note?: string) => {
    clearTimeout(expiry)
    const n = ++seq
    dispatch({ type: 'review', seq: n, note })
    return n
  }

  return {
    phase,
    edit: () => dispatch({ type: 'edit' }),
    fail: (messages) => dispatch({ type: 'reviewFailed', seq: start(), messages }),
    note: (i) => dispatch({ type: 'intent', intent: i }),
    leave() {
      left++
      seq++
      sending = false
      clearTimeout(expiry)
      phase.set({ kind: 'editing' })
    },
    async review(params, label, note) {
      if (sending) return
      const n = start(note)
      const started = Date.now()
      try {
        const i = await api.preview(params)
        if (i.accountNumber !== params.accountNumber) throw new Error('The server reviewed this order for another account. Nothing was sent.')
        if (n !== seq) return
        // The server starts the lifetime before the dry run. Measure from the
        // request, so clock skew and time spent in preview never add time.
        until = started + (i.expiresAt - i.createdAt)
        dispatch({ type: 'reviewed', seq: n, intent: i, label: label(i), note })
        checkExpiry(i.id)
      } catch (e) {
        dispatch({ type: 'reviewFailed', seq: n, messages: [...(note ? [note] : []), (e as Error).message] })
      }
    },
    async send() {
      const p = phase.get()
      if (sending || !canSend(p)) return undefined
      clearTimeout(expiry)
      if (Date.now() >= until) {
        dispatch({ type: 'expired', id: p.intent.id })
        return phase.get()
      }
      const at = left
      sending = true
      dispatch({ type: 'send' })
      try {
        const i = await api.submit(p.intent, signedWords(p))
        if (at !== left) return undefined
        sink.put(i)
        dispatch({ type: 'answered', intent: i })
      } catch (e) {
        if (at !== left) return undefined
        const message = (e as Error)?.message ?? String(e)
        if (isLostAnswer(e)) {
          sink.lost(p.intent)
          dispatch({ type: 'lost', note: message })
          void ask(p.intent.id, at)
        } else {
          dispatch({ type: 'notSent', note: message, expired: Date.now() >= until })
          checkExpiry(p.intent.id)
        }
      } finally {
        if (at === left) sending = false
      }
      return phase.get()
    }
  }
}

/** What is signed, and what every result of it is headed with: the stored order and its own account, whichever is on screen. */
export const signedWords = (p: { label: string; intent: OrderIntent }) => `${p.label} · account ${tail(p.intent.accountNumber)}`

/** An account as shown on small screens: …0001 */
export const tail = (account: string) => `…${account.slice(-4)}`

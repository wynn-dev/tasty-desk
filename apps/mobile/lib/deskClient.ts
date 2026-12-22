// The connection's client, with the lock in front of it: while the app is
// locked nothing that acts leaves this phone, whoever asks (a sheet still open
// beneath the lock screen, an approval, a Face ID prompt answered as the app
// locked). What only reads or keeps the desk up to date runs on.
import { METHOD_PERMISSION, TastyDeskClient, type ConfirmedContent, type MethodName, type Params, type Result, type TradeConfirmer } from '@tasty-desk/protocol'
import { assertUnlocked } from './lock'

/** Actions among the methods that need no more than the read permission. */
const ACTS: ReadonlySet<MethodName> = new Set<MethodName>(['approvals.respond', 'server.setReadOnly', 'device.setTradeKey', 'account.select', 'intents.acknowledge'])
export const acts = (m: MethodName) => METHOD_PERMISSION[m] !== 'read' || ACTS.has(m)

export class DeskClient extends TastyDeskClient {
  override async call<M extends MethodName>(method: M, ...args: Params<M> extends void ? [] : [Params<M>]): Promise<Result<M>> {
    if (acts(method)) assertUnlocked()
    return super.call(method, ...args)
  }

  /** Refused before the prompt, and again when it was answered: what is signed and how stays the protocol's. */
  override async confirmedCall<M extends MethodName>(method: M, params: Params<M>, content: ConfirmedContent, confirm: TradeConfirmer, summary: string, onSend?: () => void): Promise<Result<M>> {
    assertUnlocked()
    const unlocked: TradeConfirmer = async (payload, words) => {
      const signature = await confirm(payload, words)
      assertUnlocked()
      return signature
    }
    return super.confirmedCall(method, params, content, unlocked, summary, onSend)
  }
}

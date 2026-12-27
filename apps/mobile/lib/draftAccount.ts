// The account an order is written for. The app shows one account at a time, and
// a notice or Portfolio can show another meanwhile: an order somebody wrote
// stays with the account it was written under, and is never reviewed for one
// that merely happens to be shown.
import { account } from './data'
import type { TicketDraft } from './ticket'

/** By the order's legs: edits of size, prices and duration keep them, and Undo brings the same ones back. */
const writtenFor = new WeakMap<object, string>()

/** Undefined: none in particular, so the one that is shown. Also when the login no longer has it. */
export const accountFor = ({ legs }: Pick<TicketDraft, 'legs'>): string | undefined => {
  const n = writtenFor.get(legs)
  return account.get()?.accounts.some((a) => a.accountNumber === n) ? n : undefined
}
/** Somebody wrote it, looking at the account that is shown now. The first time counts. */
export function wrote({ legs }: Pick<TicketDraft, 'legs'>) {
  const n = account.get()?.accountNumber
  if (n && legs.length && !accountFor({ legs })) writtenFor.set(legs, n)
}
/** It is for this account from now on; undefined: for whichever is shown. */
export function writeFor({ legs }: Pick<TicketDraft, 'legs'>, accountNumber: string | undefined) {
  if (accountNumber) writtenFor.set(legs, accountNumber)
  else writtenFor.delete(legs)
}

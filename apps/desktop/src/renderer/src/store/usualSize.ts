import { readSizes, sentSize, type UsualSizes } from '@tasty-desk/core/usualSize'
import type { ConnectionStatus, OrderIntent } from '@shared/types'
import { getUserState, setUserState } from './userState'

// The size of the last opening order of each kind sent from a ticket, kept on
// the server like the other user state. The simulator, the sandbox and the
// live account each have their own: a practice size is never offered for real.

type ShownEnv = ConnectionStatus['env']
const key = (env: ShownEnv) => `ticket/sizes/${env}`

export const usualSizes = (env: ShownEnv | undefined): UsualSizes => (env && env !== 'unknown' ? readSizes(getUserState(key(env))) : {})

/** An order from a ticket was answered. */
export function rememberSize(i: OrderIntent) {
  const size = sentSize(i)
  if (size) setUserState(key(i.env), { ...usualSizes(i.env), ...size })
}

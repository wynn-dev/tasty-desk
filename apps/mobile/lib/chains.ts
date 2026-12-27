// Every option chain loaded since the app started, by underlying: the option
// screen shows them, and a staged spread's risk is worked out from its own.
import type { OptionChain } from '@tasty-desk/core/types'

export const chains = new Map<string, OptionChain>()

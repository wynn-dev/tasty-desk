// The Options tab: the followed symbol's chain and volatility, with its chart
// beside them where there is room.
import { Chain } from './Chain'
import { Desk } from './Desk'

export const OptionsScreen = () => <Desk tab="options" under own={<Chain />} />

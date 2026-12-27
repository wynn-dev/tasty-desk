// Something is on its way. A simulator suite waits until nothing on the screen
// moves (lib/testing.ts), and a spinner never stops: there it stands still.
import * as UI from 'one/ui'
import { TEST_HOOKS } from '../lib/hooks'
import { useStore } from '../lib/store'
import { noCanvas } from '../lib/testing'
import { Sign } from './Sign'

export function Busy() {
  const still = useStore(noCanvas)
  return TEST_HOOKS && still ? <Sign name="ellipsis" size={15} /> : <UI.Spinner size="regular" />
}

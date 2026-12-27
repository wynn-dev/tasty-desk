// The sheet that changes or cancels a working order, beside the screens and not
// in one of them: a fold, a turn or another tab swaps those, and never this.
import { orderSheet } from '../lib/orderSheet'
import { useStore } from '../lib/store'
import { CancelReview } from './CancelReview'
import { ChangePrice } from './ChangePrice'

export function OrderSheets() {
  const s = useStore(orderSheet)
  if (!s) return null
  return s.kind === 'cancel' ? <CancelReview target={s.target} from={s.from} /> : <ChangePrice key={`${s.order.id}:${s.price ?? ''}`} order={s.order} price={s.price} />
}

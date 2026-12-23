// The sheet that changes or cancels a working order, beside the screens and not
// in one of them: a fold, a turn or another tab swaps those, and never this.
import { useEffect } from 'react'
import { showInSheet, unseen } from '../lib/answers'
import { orderSheet } from '../lib/orderSheet'
import { useStore } from '../lib/store'
import { useVisible } from './Answers'
import { CancelReview } from './CancelReview'
import { ChangePrice } from './ChangePrice'

export function OrderSheets() {
  const s = useStore(orderSheet)
  const visible = useVisible(1) && !!s
  const kept = useStore(unseen)
  useEffect(() => (visible ? showInSheet() : undefined), [visible, kept])
  if (!s) return null
  return s.kind === 'cancel' ? <CancelReview target={s.target} /> : <ChangePrice key={`${s.order.id}:${s.price ?? ''}`} order={s.order} price={s.price} />
}

import { CHECK_FIRST } from '@tasty-desk/core/orderWords'
import type { ReactNode } from 'react'
import { Confirm } from './Confirm'

/** What Dismiss asks of an order that may still be out there (`mayBeOut`), in the status bar and in Orders alike. `terms`: the order it is about. */
export const AskDismiss = ({ terms, children, onConfirm, onCancel }: { terms: string; children: ReactNode; onConfirm: () => void; onCancel: () => void }) => (
  <Confirm title="Is it certain what became of this order?" confirmLabel="I checked, dismiss" terms={terms} onConfirm={onConfirm} onCancel={onCancel}>
    <div>{children}</div>
    <p className="warn-box">{CHECK_FIRST}</p>
  </Confirm>
)

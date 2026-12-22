import type { ReactNode } from 'react'
import { Modal } from './Modal'

/** A small in-app confirmation. "Keep" has the first focus; Escape keeps too. */
export function Confirm({
  title,
  children,
  confirmLabel,
  danger,
  busy,
  sending,
  onConfirm,
  onCancel
}: {
  title: string
  children?: ReactNode
  confirmLabel: string
  danger?: boolean
  /** not ready to confirm yet (a review is loading or failed); Keep still works */
  busy?: boolean
  /** confirmed and on its way: too late to keep, so nothing here can be pressed until the answer is in */
  sending?: boolean
  onConfirm: () => void
  onCancel: () => void
}) {
  const keep = sending ? undefined : onCancel
  return (
    <Modal className="confirm-dialog" label={title} alert onEscape={keep} onBackdrop={keep}>
      <h2>{title}</h2>
      {children}
      <div className="modal-actions">
        <span className="spacer" />
        <button data-safe disabled={sending} onClick={keep}>
          Keep
        </button>
        <button className={danger ? 'primary sell' : 'primary'} disabled={busy || sending} onClick={onConfirm}>
          {busy || sending ? 'Waiting…' : confirmLabel}
        </button>
      </div>
    </Modal>
  )
}

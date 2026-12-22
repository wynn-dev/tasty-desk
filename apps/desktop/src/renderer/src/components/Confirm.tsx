import type { ReactNode } from 'react'
import { Modal } from './Modal'

/** A small in-app confirmation. "Keep" has the first focus; Escape keeps too. */
export function Confirm({
  title,
  children,
  confirmLabel,
  danger,
  busy,
  onConfirm,
  onCancel
}: {
  title: string
  children?: ReactNode
  confirmLabel: string
  danger?: boolean
  busy?: boolean
  onConfirm: () => void
  onCancel: () => void
}) {
  return (
    <Modal className="confirm-dialog" label={title} alert onEscape={onCancel} onBackdrop={onCancel}>
      <h2>{title}</h2>
      {children}
      <div className="modal-actions">
        <span className="spacer" />
        <button data-safe onClick={onCancel}>
          Keep
        </button>
        <button className={danger ? 'primary sell' : 'primary'} disabled={busy} onClick={onConfirm}>
          {busy ? 'Waiting…' : confirmLabel}
        </button>
      </div>
    </Modal>
  )
}

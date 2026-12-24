import type { ReactNode } from 'react'
import { ActButton } from './ActButton'
import { Modal } from './Modal'

/** A small in-app confirmation. "Keep" has the first focus; Escape keeps too. */
export function Confirm({
  title,
  children,
  confirmLabel,
  keepLabel = 'Keep',
  danger,
  busy,
  sending,
  offline,
  onStop,
  unsent = 'Nothing sent yet…',
  terms,
  onConfirm,
  onCancel
}: {
  title: string
  children?: ReactNode
  confirmLabel: string
  keepLabel?: string
  danger?: boolean
  /** not ready to confirm yet (a review is loading or failed); Keep still works */
  busy?: boolean
  /** confirmed and on its way: too late to keep, so nothing here can be pressed until the answer is in */
  sending?: boolean
  /** confirming needs the server: why it can't now (see useOffline) */
  offline?: string
  /** gives up what is on its way, while that is still possible (see useStop) */
  onStop?: () => void
  /** what the button says while that is possible and there is no connection to send over */
  unsent?: string
  /** everything confirming sends (see ActButton) */
  terms: string
  onConfirm: (terms: string) => void
  onCancel: () => void
}) {
  const keep = sending ? undefined : onCancel
  return (
    <Modal className="confirm-dialog" label={title} alert onEscape={keep} onBackdrop={keep}>
      <h2>{title}</h2>
      {children}
      <div className="modal-actions">
        <span className="spacer" />
        <button data-safe disabled={sending && !onStop} onClick={onStop ?? keep}>
          {onStop ? 'Stop' : keepLabel}
        </button>
        <ActButton className={danger ? 'primary sell' : 'primary'} disabled={busy || sending || !!offline} title={offline} terms={terms} onAct={onConfirm}>
          {sending ? (onStop ? (offline ? unsent : 'Sending…') : 'Waiting…') : offline ? 'Offline' : busy ? 'Waiting…' : confirmLabel}
        </ActButton>
      </div>
    </Modal>
  )
}

import { useEffect, type ReactNode } from 'react'
import { createPortal } from 'react-dom'

/** A small in-app confirmation (Enter confirms, Escape cancels). */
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
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        onCancel()
      } else if (e.key === 'Enter' && !busy) {
        e.preventDefault()
        onConfirm()
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [onConfirm, onCancel, busy])
  return createPortal(
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onCancel()}>
      <div className="modal confirm-dialog" role="alertdialog" aria-label={title}>
        <h2>{title}</h2>
        {children}
        <div className="modal-actions">
          <span className="spacer" />
          <button onClick={onCancel}>Keep</button>
          <button className={danger ? 'primary sell' : 'primary'} autoFocus disabled={busy} onClick={onConfirm}>
            {busy ? 'Waiting…' : confirmLabel}
          </button>
        </div>
      </div>
    </div>,
    document.body
  )
}

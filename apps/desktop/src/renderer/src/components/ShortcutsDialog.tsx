import { SHORTCUTS } from '@shared/shortcuts'
import { Modal } from './Modal'
import './shortcuts.css'

export function ShortcutsDialog({ onClose }: { onClose: () => void }) {
  return (
    <Modal className="shortcuts-dialog" label="Keyboard Shortcuts" onEscape={onClose} onBackdrop={onClose}>
      <h2>Keyboard Shortcuts</h2>
      <div className="shortcuts" tabIndex={0} data-safe aria-label="All shortcuts">
        {SHORTCUTS.map((g) => (
          <section key={g.title}>
            <h3>{g.title}</h3>
            <dl>
              {g.rows.map(([keys, what]) => (
                <div key={keys + what}>
                  <dt>{what}</dt>
                  <dd>{keys}</dd>
                </div>
              ))}
            </dl>
          </section>
        ))}
      </div>
      <div className="modal-actions">
        <span className="spacer" />
        <button className="primary" onClick={onClose}>
          Done
        </button>
      </div>
    </Modal>
  )
}

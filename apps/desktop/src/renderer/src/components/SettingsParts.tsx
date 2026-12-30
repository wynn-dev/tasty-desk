import { useId, type ReactNode } from 'react'

/** Settings that belong together, under a small heading. `note`: what of them is on its way to the server, on the heading's line so that nothing moves for it. */
export function Group({ title, note, children }: { title: string; note?: string; children: ReactNode }) {
  const id = useId()
  return (
    <section className="set-group" role="group" aria-labelledby={id}>
      <h4>
        <span id={id}>{title}</span>
        {note && (
          <span className="set-note" role="status" title={note}>
            {note}
          </span>
        )}
      </h4>
      {children}
    </section>
  )
}

/** One setting: its name at the left, its control at the right, and what follows from the choice under it. */
export function Field({ name, htmlFor, hint, children }: { name: string; htmlFor?: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <div className="set-field">
      {htmlFor ? (
        <label className="set-name" htmlFor={htmlFor}>
          {name}
        </label>
      ) : (
        <span className="set-name">{name}</span>
      )}
      <div>
        <div className="set-control">{children}</div>
        {hint && <p className="set-hint">{hint}</p>}
      </div>
    </div>
  )
}

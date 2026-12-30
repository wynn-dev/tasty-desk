import { SHORTCUTS } from '@shared/shortcuts'
import './shortcuts.css'

export function ShortcutsSection() {
  return (
    <div className="shortcuts">
      {SHORTCUTS.map((g) => (
        <section key={g.title}>
          <h4>{g.title}</h4>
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
  )
}

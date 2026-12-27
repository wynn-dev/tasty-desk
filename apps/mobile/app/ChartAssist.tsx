// The chart for VoiceOver and Switch Control, which see one picture in a
// canvas: what it shows in words, and a button for each order, alert and
// drawing on it. They lie over the plot, unseen; each does what its line's own
// tap or handle leads to.
import type { Insets } from '../lib/layout'

export interface AssistAct {
  id: string
  label: string
  onClick: () => void
}

export function ChartAssist({ words, acts, clear }: { words: string; acts: readonly AssistAct[]; clear: Insets }) {
  return (
    <div className="chartAssist" style={{ left: clear.left, right: clear.right, top: clear.top, bottom: clear.bottom }} data-testid="chart-assist">
      <div role="img" aria-label={words} className="assistWords" />
      {acts.map((a) => (
        <button key={a.id} type="button" className="assistAct" aria-label={a.label} onClick={a.onClick} />
      ))}
    </div>
  )
}

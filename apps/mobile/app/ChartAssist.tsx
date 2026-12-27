// The chart for VoiceOver and Switch Control, which see one picture in a
// canvas: what it shows in words, and a button for each order, alert and
// drawing on it. They lie over the plot, unseen; each does what its line's own
// tap or handle leads to.
import { useEffect, useState } from 'react'
import type { Insets } from '../lib/layout'

export interface AssistAct {
  id: string
  label: string
  onClick: () => void
}

/** The price moves on without the chart being drawn again by React: `spoken` is asked again this often. */
const AGAIN = 2000

export function ChartAssist({ spoken, acts, clear }: { spoken: () => string; acts: readonly AssistAct[]; clear: Insets }) {
  const [words, setWords] = useState(spoken)
  useEffect(() => {
    setWords(spoken())
    const timer = setInterval(() => setWords(spoken()), AGAIN)
    return () => clearInterval(timer)
  }, [spoken])
  return (
    <div className="chartAssist" style={{ left: clear.left, right: clear.right, top: clear.top, bottom: clear.bottom }} data-testid="chart-assist">
      <div role="img" aria-label={words} className="assistWords" />
      {acts.map((a) => (
        <button key={a.id} type="button" className="assistAct" aria-label={a.label} onClick={a.onClick} />
      ))}
    </div>
  )
}

// What was just done, said in the bar for a few seconds (lib/barTakes.ts), with
// Undo where it can be taken back. The words stand where the symbol does and do
// what it does: a tap changes the symbol, and a swipe over them goes to the next.
import { sayInBar } from '../lib/barTakes'
import { barSheet } from '../lib/nav'
import { useBarUp } from './barUp'
import { Sign } from './Sign'

/** Points across. */
export const UNDO = 72

export function SaidInBar({ title, more, undo }: { title: string; more?: string; undo?: () => void }) {
  // with the bar away it stands on the chart itself, where no sheet of the bar's opens
  const bar = useBarUp()
  const words = (
    <>
      <Sign name="checkmark" size={16} tone="accent" />
      <span className="barLines">
        <span className="saidTitle">{title}</span>
        {more ? <span className="barPrice muted">{more}</span> : null}
      </span>
    </>
  )
  const find = () => {
    sayInBar(null)
    barSheet.set('find')
  }
  const back = undo ? (
    <button type="button" className="barInterval" style={{ width: UNDO }} data-testid="alert-undo" onClick={undo}>
      Undo
    </button>
  ) : null
  return bar ? (
    <>
      <button type="button" className="barSymbol" style={{ gap: 10 }} aria-label={`${[title, more].filter(Boolean).join(', ')}. Change symbol`} data-testid="alert-set" onClick={find}>
        {words}
      </button>
      {back}
    </>
  ) : (
    <div className="barRow" style={{ padding: '0 6px 0 14px', gap: 10 }} role="status" data-testid="alert-set">
      {words}
      <span className="grow" />
      {back}
    </div>
  )
}

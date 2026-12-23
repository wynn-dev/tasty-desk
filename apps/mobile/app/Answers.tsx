// What became of an order, a change or a cancel whose own screen is not up any
// more: told on whichever screen is, until it was seen (lib/answers.ts).
import { One } from 'one'
import { useEffect, useSyncExternalStore } from 'react'
import { answerSeen, covered, inTicket, placesShown, showInPlace, ticketShown, unseen, type Answer, type Place } from '../lib/answers'
import { intents } from '../lib/intents'
import { lock } from '../lib/lock'
import { ticketPhase } from '../lib/orders'
import { useStore } from '../lib/store'
import { pt } from '../lib/textScale'
import { plainWords } from '../lib/ticket'
import { IntentOutcome } from './IntentView'

/** Nobody reads a screen under a sheet, or of an app that is locked or not in front. */
export function useVisible(): boolean {
  const locked = useStore(lock, (l) => l.locked)
  const under = useStore(covered) > 0
  const active = useSyncExternalStore((l) => One.AppState.subscribe(l), () => One.AppState.current() === 'active')
  return active && !locked && !under
}

/** This screen shows what a change or a cancel made from it came to. */
export function useTells(place: Place) {
  const visible = useVisible()
  const kept = useStore(unseen)
  useEffect(() => showInPlace(place, visible), [place, visible, kept])
}

export function Answers() {
  const list = useStore(unseen)
  const phase = useStore(ticketPhase)
  const shown = useStore(ticketShown)
  const places = useStore(placesShown)
  return (
    <>
      {list
        .filter((a) => !(a.place ? places[a.place] : shown && inTicket(a, phase)))
        .map((a) => (
          <Strip key={a.intent.id} answer={a} />
        ))}
    </>
  )
}

function Strip({ answer: a }: { answer: Answer }) {
  const id = a.intent.id
  const i = useStore(intents, (l) => l.find((x) => x.id === id)) ?? a.intent
  return (
    <div className="banner" style={{ flex: 'none', padding: '4px 0 4px 12px' }} data-testid="answer">
      <div className="col" style={{ flex: 1, gap: 2, minWidth: 0 }}>
        <span style={{ fontSize: pt(12) }}>{a.words}</span>
        {a.notSent ? (
          <span className="down" style={{ fontSize: pt(12.5), fontWeight: 600 }}>
            Not sent · {plainWords(a.notSent)}
          </span>
        ) : (
          <IntentOutcome intent={i} />
        )}
      </div>
      <button type="button" className="iconBtn" style={{ width: 44, minHeight: 44, flex: 'none' }} onClick={() => answerSeen(id)} aria-label="Close" data-testid="answer-close">
        ✕
      </button>
    </div>
  )
}

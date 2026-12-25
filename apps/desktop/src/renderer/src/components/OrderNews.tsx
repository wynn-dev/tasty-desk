import { useEffect, useState } from 'react'
import { fullText, inOrder, isLate, type NewsItem } from '@shared/orderNews'
import { tasty } from '../api'
import { fmtAsOf } from '../format'
import { useAccount, useNews } from '../store/app'
import { Icon } from './common'

/** as long as the `result-new` animation */
const ARRIVES_MS = 1600
/** as many lines as its tooltip has */
const TIP_MAX = 12

/**
 * Orders that filled, were rejected or ended, whoever sent them, and price
 * alerts that were reached: one line until it is clicked, which shows them in
 * Orders or in the list of alerts. What came of a send from this app
 * is beside it, in OrderResults.
 */
export function OrderNews() {
  const { items } = useNews()
  const account = useAccount().selected
  const line = inOrder(items)
  const first: NewsItem | undefined = line[0]
  const newest = first && `${first.id} ${first.told}`
  const [arrived, setArrived] = useState<string>()
  useEffect(() => {
    if (!newest) return
    setArrived(newest)
    const t = setTimeout(() => setArrived(undefined), ARRIVES_MS)
    return () => clearTimeout(t)
  }, [newest])

  const whose = (n: NewsItem) => (!n.accountNumber || n.accountNumber === account ? '' : `…${n.accountNumber.slice(-4)} `)
  return (
    <span className="order-news" role="status">
      {first && (
        <button
          className={`ghost news-${first.kind}${arrived === newest ? ' new' : ''}`}
          title={[...line.slice(0, TIP_MAX).map((n) => `${fmtAsOf(n.at)}  ${whose(n)}${fullText(n)}`), line.length > TIP_MAX && `and ${line.length - TIP_MAX} more`, first.kind === 'alert' ? 'Click to see your price alerts' : 'Click to see it in Orders'].filter(Boolean).join('\n')}
          onClick={() => void tasty.openNews(items.map((n) => n.id))}
        >
          {/* what has no room goes whole, from the end: half a price reads as another one */}
          <span className="news-parts">
            <span className="news-words">
              {whose(first) && <span className="muted">{whose(first)}</span>}
              {first.words}
            </span>
            {[first.price, first.rest, isLate(first) && ` · ${fmtAsOf(first.at)}`, first.why].map((part, n) => part && <span key={n} className={n === 0 ? 'news-price' : undefined}>{part}</span>)}
          </span>
          <span className="news-brief">{line.length} new</span>
          {line.length > 1 && <b className="news-more">+{line.length - 1}</b>}
        </button>
      )}
    </span>
  )
}

export function NewsSound() {
  const { muted } = useNews()
  const label = muted ? 'The sound of orders and alerts is off' : 'The sound of orders and alerts is on'
  return (
    <button className="icon sound-btn" title={`${label}: click to turn it ${muted ? 'on' : 'off'}`} aria-label="Order and alert sound" aria-pressed={!muted} onClick={() => tasty.muteNews(!muted)}>
      <Icon name={muted ? 'soundoff' : 'sound'} />
    </button>
  )
}

// What belongs on every screen: a refused connection, a pairing link that was
// not used, an exit a bracket lost, and what became of an order whose ticket is
// gone from the screen. They float above the bar, over a full screen chart too,
// and never push anything. None about an order leaves by itself.
import { conn } from '../lib/conn'
import { noticesMost } from '../lib/layout'
import { opened } from '../lib/openedLink'
import { useStore } from '../lib/store'
import { Answers, LostExits, useTold } from './Answers'
import { barInsets } from './Page'
import { windowShape } from './reserve'

export const useNotices = () => {
  const failed = useStore(conn, (c) => c.state === 'failed')
  const link = useStore(opened, (o) => !!o && 'unused' in o)
  return useTold() + Number(failed) + Number(link)
}

/** Over the screens, clear of the system's bars. */
export function FloatingNotices() {
  const bars = useStore(barInsets)
  const shape = useStore(windowShape)
  if (!useNotices()) return null
  const room = (shape?.width ?? 402) - bars.left - bars.right - 16
  return (
    <div className="notices" style={{ position: 'absolute', left: bars.left + 8, bottom: bars.bottom + 8, width: Math.min(room, 440) }}>
      <Notices most={noticesMost(shape?.height ?? 678)} />
    </div>
  )
}

/** `most`: they scroll from there. */
export function Notices({ most }: { most: number }) {
  const count = useNotices()
  if (!count) return null
  return (
    <div className="col" style={{ flex: 'none' }} data-testid="notices">
      {/* so that nobody takes the ones in view for all there are */}
      {count > 1 ? (
        <span className="lbl" style={{ flex: 'none', padding: '8px 14px 4px' }} data-testid="notices-count">
          {count} notices
        </span>
      ) : null}
      <div className="col scroll" style={{ flex: 'none', maxHeight: most }} data-testid="notices-list">
        <FailedBanner />
        <UnusedLink />
        {/* first, as it answers what was just done: not below any number of older notices */}
        <Answers />
        <LostExits />
      </div>
    </div>
  )
}

function FailedBanner() {
  const c = useStore(conn)
  if (c.state !== 'failed') return null
  return (
    <div className="banner bannerErr" style={{ flex: 'none' }} data-testid="refused-banner">
      {c.closeCode === 4403 ? 'This iPhone was revoked on the server. Unpair in Settings and pair again.' : c.error ?? 'The server refused this iPhone.'}
    </div>
  )
}

/** A pairing link was opened while this iPhone is paired (lib/openedLink.ts): it changed nothing, and nothing of it is kept. */
function UnusedLink() {
  const told = useStore(opened, (o) => !!o && 'unused' in o)
  const server = useStore(conn, (c) => c.pairing?.serverName ?? c.pairing?.url)
  if (!told) return null
  return (
    <div className="banner bannerWarn" style={{ flex: 'none', padding: '4px 0 4px 12px' }} role="alert" data-testid="link-unused">
      <span style={{ flex: 1, minWidth: 0 }}>
        {`A pairing link was opened, but this iPhone is already paired with ${server ?? 'a server'}. Nothing was changed, and the link was not kept. To pair with another server, unpair in Settings first.`}
      </span>
      <button type="button" className="iconBtn" style={{ width: 44, minHeight: 44, flex: 'none' }} onClick={() => opened.set(null)} aria-label="Dismiss" data-testid="link-unused-close">
        ✕
      </button>
    </div>
  )
}

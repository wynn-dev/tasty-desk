// tastydesk://pair?url=…&code=… (the QR from `tdsrv pair`, scanned with the
// system Camera, or a tapped link). The router delivers it as this route.
import '../app/boot'
import { useSearchParams } from 'one'
import { App } from '../app/App'

export default function PairRoute() {
  const p = useSearchParams()
  return <App pairLink={`tastydesk://pair?${p.toString()}`} />
}

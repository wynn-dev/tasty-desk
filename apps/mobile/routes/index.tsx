import { useHinge, useReservedRegions, useSizeClass, useWindowSegments, useWindowSize } from 'one'
import * as UI from 'one/ui'

function Info() {
  const sc = useSizeClass()
  const hinge = useHinge()
  const regions = useReservedRegions({ includeInactive: true })
  const segs = useWindowSegments()
  const win = useWindowSize()
  return (
    <div style={{ padding: 40, color: '#ddd', fontSize: 13 }}>
      <p>win {JSON.stringify(win)}</p>
      <p>size {JSON.stringify(sc)}</p>
      <p>hinge {JSON.stringify(hinge)}</p>
      <p>regions {JSON.stringify(regions)}</p>
      <p>segments {JSON.stringify(segs)}</p>
      <p>dpr {String(globalThis.devicePixelRatio)} raf {typeof requestAnimationFrame}</p>
    </div>
  )
}

export default function Probe() {
  return (
    <UI.ReservedRegions.Provider style={{ flex: 1, backgroundColor: '#121212' }}>
      <Info />
    </UI.ReservedRegions.Provider>
  )
}

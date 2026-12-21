import { useEffect, useState } from 'react'
import { tasty } from '../api'
import { useFreshness, useStatus } from '../store/app'

export const fmtAsOf = (t: number) => {
  const d = new Date(t)
  const today = new Date().toDateString() === d.toDateString()
  return d.toLocaleString([], today ? { hour: '2-digit', minute: '2-digit', hour12: false } : { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })
}

/**
 * A slim line under the account strip while the desk is not live: what it is
 * waiting for, and how old the numbers on screen are. Hidden for the first
 * moment of a connect so a fast start does not flash it.
 */
export function ConnectionBanner() {
  const status = useStatus()
  const fresh = useFreshness()
  const server = status?.server
  const waiting = !!server && server.state !== 'unpaired' && !fresh.live
  const [show, setShow] = useState(false)

  useEffect(() => {
    if (!waiting) return setShow(false)
    const t = setTimeout(() => setShow(true), server?.state === 'connecting' || server?.state === 'connected' ? 900 : 0)
    return () => clearTimeout(t)
  }, [waiting, server?.state])

  if (!waiting || !show || !server) return null
  const name = server.serverName ?? server.url ?? 'the server'
  let what: string
  if (server.state === 'connected') what = 'Connected. Loading the account…'
  else if (server.state === 'connecting') what = `Connecting to ${name}…`
  else if (server.state === 'error') what = `${name} refused this device${server.error ? `: ${server.error}` : ''}`
  else what = `Offline. Reconnecting to ${name}…${server.error ? ` (${server.error})` : ''}`
  return (
    <div className={`conn-banner conn-banner-${server.state}`} role="status">
      <i />
      <span>{what}</span>
      {fresh.asOf && <span className="muted">Showing data from {fmtAsOf(fresh.asOf)}.</span>}
      <span className="spacer" />
      {server.state !== 'connected' && server.state !== 'connecting' && (
        <button className="small" onClick={() => void tasty.reconnectServer()}>
          Reconnect
        </button>
      )}
    </div>
  )
}

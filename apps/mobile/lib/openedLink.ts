// What a tastydesk:// link does when it is opened from outside the app: the
// Camera's QR scan, a message, a web page. Whoever wrote the link chose every
// word of it, so it never pairs by itself. An unpaired phone shows where the
// link leads and waits for Pair. A paired phone says the link was not used and
// keeps nothing of it. Any other link does nothing at all.
import { parsePairingLink } from '@tasty-desk/protocol'
import { One } from 'one'
import { conn } from './conn'
import { createStore } from './store'

/** `offer`: a pairing link the pairing screen asks about. `unused`: one came while paired, told until dismissed. */
export type Opened = { offer: string } | { unused: true } | null

export const opened = createStore<Opened>(null)

/** As parsePairingLink tells one, before it looks at what the link says. */
export function isPairingLink(url: string): boolean {
  try {
    const u = new URL(url.trim())
    return u.protocol === 'tastydesk:' && (u.host === 'pair' || u.pathname.replace(/^\/+/, '') === 'pair')
  } catch {
    return false
  }
}

/** After a link was opened. The newest pairing link is the one asked about. */
export function afterLink(was: Opened, url: string | null | undefined, paired: boolean): Opened {
  if (!url || !isPairingLink(url)) return was
  if (paired) return was && 'unused' in was ? was : { unused: true }
  return was && 'offer' in was && was.offer === url ? was : { offer: url }
}

const NAME_MOST = 40

/** The server an opened link asks to pair with. Throws, as pairing would, when the link cannot be used. */
export function offered(link: string): { address: string; name?: string } {
  const l = parsePairingLink(link)
  // one short line, whatever was written into the link
  const name = [...(l.name ?? '').replace(/[\p{C}\p{Z}]+/gu, ' ').trim()]
  return { address: l.url, name: name.length > NAME_MOST ? `${name.slice(0, NAME_MOST).join('').trimEnd()}…` : name.join('') || undefined }
}

let watching = false

/** Once per run of the app: iOS hands over the link the app was started with at any time it is asked. */
export function watchLinks(): void {
  if (watching) return
  watching = true
  const paired = () => !!conn.get().pairing
  const take = (url: string | null) => opened.set((was) => afterLink(was, url, paired()))
  void One.Linking.initialURL().then(take)
  One.Linking.subscribe(take)
  // a link belongs to the state it was opened in: none is left for after a pairing or an unpairing
  let before = paired()
  conn.subscribe(() => {
    if (paired() === before) return
    before = paired()
    opened.set(null)
  })
}

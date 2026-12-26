import type { ServerUpdate } from '@tasty-desk/protocol'

// What the app says about updates: its own (main/updates.ts) and its server's (main/serverUpdate.ts).

/** Why an update did not come. */
export type UpdateFail = 'offline' | 'github' | 'space' | 'place' | 'rights' | 'refused' | 'install' | 'kept'

export interface UpdateState {
  /** the version that runs */
  version: string
  /** looks for updates by itself */
  auto: boolean
  /** `never`: a build that was not released, and is not updated */
  step: 'never' | 'idle' | 'checking' | 'current' | 'downloading' | 'ready' | 'failed'
  /** the version being downloaded, or ready; with `idle`: found, and only downloaded when asked for */
  next?: string
  fail?: UpdateFail
  /** what exactly went wrong, as it was reported */
  detail?: string
  /** the newest finished server on the release page: for one that cannot look itself */
  server?: string
}

/** What the paired server can do, says and does about its own update. */
export interface ServerHalf {
  connected: boolean
  /** the version that runs; while it is away, the one that ran */
  version?: string
  /** it can update itself: from 0.2.7 on */
  able: boolean
  /** this device may see what the server says of its updates */
  reads: boolean
  /** this device may have it do so, and may see what comes of it */
  may: boolean
  update?: ServerUpdate
  /** it is restarting for an update, or about to: nothing is sent to it */
  restarting: boolean
  /** its update was asked for here, and goes on */
  busy: boolean
  /** what kept the one asked for here from being done, if the server does not say it itself */
  error?: string
  /** why it could not be asked for a newer version the last time */
  lookFailed?: string
}

/** Both halves, as the windows show them. */
export interface Updates {
  app: UpdateState
  /** none: not paired */
  server?: ServerHalf
  /** a press of the button is being carried out: the app's download, the server, then the app */
  both: boolean
}

/** What a restart would cut into: the owner decides. */
export type RestartHold = 'sending' | 'unsaved' | 'draft'

/** Only one of them is to be updated. */
export type UpdateHalf = 'app' | 'server'

export const releasePage = (version: string) => `https://github.com/wynn-dev/tasty-desk/releases/tag/v${version}`

/** 1.2.3 as numbers. Anything else, such as `edge` or 1.2.3-rc.1, is no finished version. */
const numbers = (version: string) => /^(\d+)\.(\d+)\.(\d+)$/.exec(version)?.slice(1).map(Number)

export function isNewer(a: string, b: string): boolean {
  const [x, y] = [numbers(a), numbers(b)]
  if (!x || !y) return false
  const at = x.findIndex((n, i) => n !== y[i])
  return at >= 0 && x[at] > y[at]
}

/** The version the server could run instead of its own. */
export function serverNext({ app, server }: Updates): string | undefined {
  if (!server) return undefined
  if (server.able || !server.connected) return server.update?.latest
  return app.server && server.version && isNewer(app.server, server.version) && isNewer(app.server, LAST_BY_HAND) ? app.server : undefined
}

/** Which halves the button would update now. */
export function toUpdate(u: Updates): { app: boolean; server: boolean } {
  const s = u.server
  return {
    app: u.app.step === 'ready' || ((u.app.step === 'downloading' || u.app.step === 'idle') && !!u.app.next),
    server: !!s?.connected && s.able && s.may && !!s.update?.canUpdate && !!s.update.latest
  }
}

/** It could be updated from here, but whether it has anything newer is not known: it has not looked, or could not. */
export const serverUnsure = (s?: ServerHalf) =>
  !!s?.connected && s.able && s.may && s.update?.canUpdate !== false && !s.update?.latest && (!s.update || !!s.lookFailed || s.update.state === 'unknown' || s.update.state === 'failed')

/** Trying again by itself does not help: a newer app is there, and it takes a hand. */
const LASTING: readonly (UpdateFail | undefined)[] = ['place', 'rights', 'refused', 'kept']
export const stuck = (u: Updates) => LASTING.includes(u.app.fail)
/** The server's update failed, and it says why until it looks again. */
export const serverFailed = (s: ServerHalf) => !!s.error || (s.update?.state === 'failed' && !!s.update.latest)

/** Is there anything newer to tell of? The app's is told of once it can be installed, or cannot. */
export const anyNewer = (u: Updates) => u.app.step === 'ready' || stuck(u) || !!serverNext(u)

const FAILED: Record<UpdateFail, [what: string, next: string]> = {
  offline: ['GitHub could not be reached.', 'Check your internet connection, then try again.'],
  github: ['GitHub did not answer as expected.', 'Try again later. The version you have goes on working.'],
  space: ['Not enough free disk space.', 'Free up about 1 GB, then try again.'],
  place: ['Tasty Desk cannot replace itself where it is.', 'Quit it, drag Tasty Desk to the Applications folder and open it from there.'],
  rights: ['Your Mac account may not replace Tasty Desk.', 'Ask someone who administers this Mac to install the new version.'],
  refused: ['The new version was refused.', 'It is not exactly what was released for Tasty Desk. Nothing was installed. Do not install it by hand either; try again later.'],
  install: ['macOS could not prepare the update.', 'Try again, or install the new version by hand from its release page.'],
  kept: ['macOS did not install the new version.', 'The old one runs, with everything as it was. Try again, or install the new version by hand from its release page.']
}

/** What each state says: first what is, then what comes of it or what to do. */
export function updateWords(s: UpdateState): [is: string, next: string] {
  switch (s.step) {
    case 'never':
      return ['A development build.', 'It does not look for updates.']
    case 'idle':
      return s.next ? ['Available.', 'Not downloaded yet.'] : ['Not looked for a newer version yet.', '']
    case 'checking':
      return ['Looking for a newer version…', '']
    case 'current':
      return ['Up to date.', '']
    case 'downloading':
      return ['Downloading…', 'You can go on working.']
    case 'ready':
      return ['Ready.', 'It is installed when you quit Tasty Desk, or now.']
    case 'failed': {
      const [is, next] = FAILED[s.fail ?? 'install']
      return [is, `${next}${s.detail ? ` (${s.detail})` : ''}`]
    }
  }
}

/** The newest release by hand, once, from a version before the server could: word for word as in the README. Linux and Mac. */
export const SERVER_BY_HAND = String.raw`(
case "$(uname -sm)" in
  Darwin*) f=tdsrv-darwin-arm64 p="$HOME/Library/Application Support/tdsrv/data/bin/tdsrv" ;;
  *aarch64) f=tdsrv-linux-arm64 p="$HOME/.local/share/tdsrv/bin/tdsrv" ;;
  *) f=tdsrv-linux-x64 p="$HOME/.local/share/tdsrv/bin/tdsrv" ;;
esac
u=https://github.com/wynn-dev/tasty-desk/releases/latest/download
cd "$(mktemp -d)" && curl -fL -O $u/$f -O $u/SHA256SUMS -O $u/SHA256SUMS.sig &&
BUN_BE_BUN=1 tdsrv -e '
  const { createHash, createPublicKey, verify } = require("crypto"), read = require("fs").readFileSync
  const [file, now] = process.argv.slice(-2), sums = read("SHA256SUMS"), [first, ...list] = String(sums).split("\n")
  const key = createPublicKey({ key: Buffer.from("MCowBQYDK2VwAyEAL2Ey30BLCnjntXKzRaft+LIjZQc/22FcskJ4+4NfBXo=", "base64"), format: "der", type: "spki" })
  const version = /^# Tasty Desk (\d+\.\d+\.\d+)$/.exec(first)?.[1]
  const ok = verify(null, sums, key, Buffer.from(String(read("SHA256SUMS.sig")), "base64")) && version && Bun.semver.order(version, now) > 0 &&
    list.includes(createHash("sha256").update(read(file)).digest("hex") + "  " + file)
  console.log(ok ? "Signed by the project: version " + version : "Not a newer version signed by the project. Nothing was changed.")
  process.exit(ok ? 0 : 1)
' $f "$(tdsrv --version)" &&
chmod +x $f && ./$f service install && test -x "$p" && sudo ln -sf "$p" /usr/local/bin/tdsrv
)`

/** The last server that has to be updated by hand: a newer release is worth the command. */
const LAST_BY_HAND = '0.2.6'

/** The same for the server, and what to type there if it takes a hand. Its own texts are shown as they are. */
export function serverWords(u: Updates): { is: string; next?: string; failed?: boolean; command?: string } {
  const s = u.server!
  const it = s.update
  if (s.restarting) return { is: 'Updating…', next: 'It restarts and comes back by itself, in two minutes at most.' }
  if (s.error) return { is: s.error, failed: true }
  if (!s.connected) return { is: 'Not connected.' }
  if (!s.able) {
    if (serverNext(u)) return { is: 'This version cannot update itself yet.', next: 'Run this once on the server’s computer, as the user whose service it is, and not while an order is being sent. After that it updates itself.', command: SERVER_BY_HAND }
    return { is: u.app.server ? 'Up to date.' : 'This version cannot update itself yet.' }
  }
  if (!s.reads) return { is: 'This device lacks the read permission.', next: 'Grant it on the server, or update the server there.' }
  if (s.lookFailed) return { is: 'Could not find out whether there is a newer version.', failed: true, next: `${s.lookFailed} Try again.` }
  if (!it) return { is: 'Asking…' }
  // `latest`: right after its restart it has not looked again
  const went = it.last?.result === 'went_back' && it.last.to === (it.latest ?? it.last.to) ? it.last : undefined
  // a failure since then is what counts now; the server only repeating that one's reason is none
  const back = went && it.state === 'failed' && !(went.reason && it.reason?.endsWith(went.reason)) ? undefined : went
  switch (it.state) {
    case 'current':
      return { is: 'Up to date.' }
    case 'downloading':
      return { is: `Downloading…${it.progress === undefined ? '' : ` ${Math.floor(it.progress * 100)}%`}` }
    case 'waiting':
      // nobody asked: it is ready, and the server keeps it for the weekend
      if (it.requested || !it.canUpdate) return { is: 'Waiting.', next: sentences(it.reason, it.fix) }
      break
    case 'installing':
      return { is: 'Updating…' }
    case 'unknown':
      if (!back) return { is: it.last?.result === 'updated' && it.last.to === it.version ? `Updated from ${it.last.from}.` : 'Not looked for a newer version yet.' }
      break
    case 'failed':
      if (!back) return { is: it.reason ?? 'The update failed.', failed: true, ...toDo(it.fix) }
  }
  if (!it.canUpdate) return { is: it.cannot ?? 'It cannot update itself.', failed: true, ...toDo(it.fix) }
  const is = back ? `${back.to} did not start, so ${back.from} runs again.${back.reason ? ` ${back.reason}` : ''}` : it.state === 'waiting' ? 'Ready.' : 'Available.'
  const why = it.state === 'waiting' ? sentences(it.reason, it.fix) : undefined
  if (!s.may) return { is, failed: !!back, next: sentences(why, 'This device may only look. Update it from one that may trade, or on the server.') }
  if (back) return { is, failed: true, next: 'It is not installed by itself again; the next version is.' }
  return { is, next: u.both && u.app.step === 'downloading' ? 'It follows once the Mac app is downloaded.' : sentences(why, 'The button below installs it now.') }
}

const sentences = (...all: (string | undefined)[]) => all.filter(Boolean).join(' ')

/** What to do is a command to copy, or a sentence. */
const toDo = (fix?: string) => (fix && /^(tdsrv|sudo) [^,]*$/.test(fix) ? { command: fix } : { next: fix })

export const HOLD_WORDS: Record<RestartHold, string> = {
  sending: 'An order, change or cancel is being sent. What has not gone out yet will not be sent, and nothing is sent twice. What came of the rest is looked up after the restart.',
  unsaved: 'An order action could not be saved to disk: after a restart, Tasty Desk has lost track of it. Check Orders and free up disk space first.',
  draft: 'An order ticket, or a price being changed in Orders or on the chart, has input that was not sent. A restart clears it.'
}

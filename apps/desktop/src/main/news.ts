import { Notification } from 'electron'
import type { NewsState } from '@shared/desktop'
import { follow, lookForAlerts, lookForNews, newBook, noticeOf, type NewsItem } from '@shared/orderNews'
import type { AccountSnapshot, Env, OrderIntent, PriceAlert } from '@shared/types'
import { testHooksEnabled } from './lock'
import { store } from './settings'

/** At most one sound in this time, whatever comes. */
const QUIET_MS = 3000
/** What comes within this time is one notification. */
const GATHER_MS = 400

interface Desk {
  /** complete accounts, and every action the server knows of; undefined while either is still being read */
  seen(): { accounts: AccountSnapshot[]; intents: OrderIntent[] } | undefined
  /** does a result that stays until it is dismissed say this already? */
  reported(n: NewsItem): boolean
  env(): Env | 'unknown'
  /** nobody has the app in front of them */
  away(): boolean
  changed(state: NewsState): void
  sound(): void
  open(items: NewsItem[]): void
}

/** Tells each fill, rejection and end, and each price alert that was reached, once: a line until it is clicked, one sound, and a notification when the app is not in front. */
export class OrderNews {
  private held = new Map<string, number>()
  private looking = false
  private timer?: NodeJS.Timeout
  /** told while nobody had the app in front: all in the one notification there is */
  private missed: NewsItem[] = []
  private notice?: Notification
  private noticeTimer?: NodeJS.Timeout
  private soundAt = 0
  /** e2e: what was shown and heard */
  readonly log = { notices: [] as { title: string; body: string; subtitle?: string }[], sounds: 0 }
  /** e2e: the Mac was asked whether the app may notify */
  asked = false

  constructor(private desk: Desk) {}

  state(): NewsState {
    const { news, server } = store
    return { items: news && server?.serverId === news.serverId ? news.line : [], muted: store.muted }
  }

  /** An account's complete report, at once: `look` waits for the actions too, and what happens until then is news. */
  follow(s: AccountSnapshot) {
    const serverId = store.server?.serverId
    if (!serverId) return
    const book = this.book(serverId)
    if (follow(book, s, Date.now())) store.setNews(book, false)
  }

  /** a rejection that a result on screen says already: not in the line, not heard, no notification */
  private untold = (n: NewsItem) => n.kind !== 'rejected' || !this.desk.reported(n)

  /** Once for all that came together. */
  look() {
    if (this.looking) return
    this.looking = true
    queueMicrotask(() => {
      this.looking = false
      clearTimeout(this.timer)
      const serverId = store.server?.serverId
      const seen = serverId && this.desk.seen()
      if (!seen) return
      const book = this.book(serverId)
      const before = book.line
      const { calls: all, changed, wait } = lookForNews(book, seen, this.held, Date.now())
      const calls = all.filter(this.untold)
      if (!book.line.every(this.untold)) book.line = book.line.filter(this.untold)
      if (wait) this.timer = setTimeout(() => this.look(), wait)
      if (!changed && book.line === before) return
      // on disk before it is told: a crash or a restart says nothing twice
      store.setNews(book, all.length > 0)
      if (book.line !== before) this.desk.changed(this.state())
      if (calls.length) this.call(calls)
    })
  }

  /** The server's price alerts, each time it says them. */
  alerts(list: readonly PriceAlert[]) {
    const serverId = store.server?.serverId
    if (!serverId) return
    const book = this.book(serverId)
    const before = book.line
    const { calls, changed } = lookForAlerts(book, list, Date.now())
    if (!changed) return
    store.setNews(book, calls.length > 0)
    if (book.line !== before) this.desk.changed(this.state())
    if (calls.length) this.call(calls)
  }

  private book(serverId: string) {
    return store.news?.serverId === serverId ? store.news : newBook(serverId)
  }

  private call(items: NewsItem[]) {
    if (!store.muted && Date.now() - this.soundAt >= QUIET_MS) {
      this.soundAt = Date.now()
      this.log.sounds++
      this.desk.sound()
    }
    if (!this.desk.away()) return
    this.missed = [...items, ...this.missed.filter((n) => !items.some((x) => x.id === n.id))]
    this.noticeTimer ??= setTimeout(() => {
      this.noticeTimer = undefined
      this.missed = this.missed.filter(this.untold)
      if (this.missed.length) this.notify()
    }, GATHER_MS)
  }

  private notify() {
    const env = this.desk.env()
    // never taken for a real trade
    const subtitle = env === 'production' ? undefined : env === 'mock' ? 'Simulator' : env === 'sandbox' ? 'Sandbox' : 'Environment unknown'
    const text = { ...noticeOf(this.missed), subtitle }
    this.log.notices.push(text)
    this.notice?.close()
    // Linux has no subtitle; the sound is our own
    const n = new Notification({ ...text, body: process.platform === 'darwin' || !subtitle ? text.body : [subtitle, text.body].filter(Boolean).join('\n'), silent: true })
    const items = this.missed
    // its own items: the app can come to the front, and forget them, before the click is told
    n.on('click', () => this.openMissed(items))
    this.notice = n
    if (!testHooksEnabled() || process.platform === 'darwin') n.show()
  }

  /**
   * A Mac asks once whether the app may notify, and shows nothing until that is answered. So it is asked when the first
   * order goes out or the first price alert is set, not by the first fill nobody saw. Electron asks when notifications are first used, for anything.
   */
  ask() {
    this.asked = true
    if (process.platform === 'darwin') Notification.isSupported()
  }

  /** A click on the notification. */
  openMissed(items = this.missed) {
    this.seen()
    if (items.length) this.desk.open(items)
  }

  /** The app is in front again: its line says it all. */
  seen() {
    this.missed = []
    this.notice?.close()
    this.notice = undefined
  }

  dismiss(ids: readonly string[]) {
    const book = store.news
    if (!book?.line.some((n) => ids.includes(n.id))) return
    book.line = book.line.filter((n) => !ids.includes(n.id))
    store.setNews(book, false)
    this.desk.changed(this.state())
  }

  mute(muted: boolean) {
    store.setMuted(muted)
    this.desk.changed(this.state())
    // heard once, to know what it is
    if (!muted) this.desk.sound()
  }

  /** Another server. */
  reset() {
    clearTimeout(this.timer)
    this.held.clear()
    this.seen()
  }
}

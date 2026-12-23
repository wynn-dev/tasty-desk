// Test fixtures (TEST_HOOKS builds only): applied from the /fixture deep link
// or from the hidden in-app control (one `open()` per test on iOS).
import { occToStreamer } from '@tasty-desk/core/symbols'
import { One } from 'one'
import { conn, pair, setUpTradeKey, unpair } from './conn'
import { TEST_HOOKS } from './hooks'
import { setNewInstall } from './install'
import type { LayoutInput } from './layout'
import { lock, lockNow } from './lock'
import { newTicket } from './orders'
import { stored, writeJson } from './persist'
import { sent } from './sent'
import { settings, ui, type CompactTab, type SideTab, type VolViewId } from './state'
import { auditing, DUO_POSES, layoutOverride, noCanvas } from './testing'
import { forcedText } from './textScale'
import { emptyDraft, stageLeg } from './ticket'

const wait = (pred: () => boolean, ms: number) =>
  new Promise<boolean>((resolve) => {
    const t0 = Date.now()
    const tick = () => (pred() ? resolve(true) : Date.now() - t0 > ms ? resolve(false) : setTimeout(tick, 50))
    tick()
  })

export async function applyFixture(p: URLSearchParams): Promise<void> {
  if (!TEST_HOOKS) return
  // the field it was typed into has the keyboard up, over the tabs
  One.Keyboard.dismiss()
  if (p.get('reset') === '1') {
    lock.set({ locked: false, prompting: false })
    await unpair()
    for (const k of One.Storage.getAllKeys()) if (k.startsWith(stored('td.'))) One.Storage.removeItem(k)
    sent.set([])
    // `fresh=1`: as if the app had just been installed
    setNewInstall(p.get('fresh') === '1')
    newTicket(emptyDraft())
    ui.set((s) => ({ ...s, symbol: { symbol: 'SPY', instrumentType: 'Equity', streamerSymbol: 'SPY' }, contract: undefined, tab: 'watch', side: 'ticket', chainMode: 'chain', volView: 'smile', chartFullscreen: false, watchlist: 'Main' }))
    settings.set((s) => ({ ...s, grid: 'auto', lockOnOpen: true, lockAfterMinutes: 5 }))
    layoutOverride.set(null)
    forcedText.set(null)
    auditing.set(false)
  }
  const canvas = p.get('canvas')
  if (canvas === '0' || canvas === '1') noCanvas.set(canvas === '0')
  if (p.get('audit')) auditing.set(p.get('audit') === '1')
  const bio = p.get('biometry')
  if (bio) One.Storage.setItem(stored('td.test.biometry'), bio)
  const grid = p.get('grid')
  if (grid === 'text' || grid === 'canvas') settings.set((s) => ({ ...s, grid }))
  const pose = p.get('pose')
  const fold = () => layoutOverride.set(pose === 'auto' ? null : ((DUO_POSES as Record<string, LayoutInput>)[pose!] ?? null))
  // `posein`: folds later, when what the test opened meanwhile is over the desk
  if (pose) Number(p.get('posein')) > 0 ? setTimeout(fold, Number(p.get('posein'))) : fold()
  const text = p.get('text')
  if (text) forcedText.set(Number(text) || null)
  const tab = p.get('tab')
  if (tab) ui.set((s) => ({ ...s, tab: tab as CompactTab, chartFullscreen: false }))
  if (p.get('full') === '1') ui.set((s) => ({ ...s, tab: 'chart', side: 'ticket', chartFullscreen: true }))
  const sym = p.get('symbol')
  if (sym) ui.set((s) => ({ ...s, symbol: { symbol: sym, instrumentType: 'Equity', streamerSymbol: sym }, contract: undefined }))
  const side = p.get('side')
  if (side) ui.set((s) => ({ ...s, side: side as SideTab, chartFullscreen: false }))
  const vol = p.get('vol')
  if (vol) ui.set((s) => ({ ...s, chainMode: vol === '0' ? 'chain' : 'vol', volView: vol === '0' ? s.volView : (vol as VolViewId) }))
  if (p.get('later') === '1') writeJson('td.tradekey.later', Date.now())
  const link = p.get('pair')
  if (link) await pair({ link, name: 'Test iPhone' })
  if (p.get('tradekey') === '1') {
    if (!(await wait(() => conn.get().state === 'ready' && conn.get().tradeKey !== 'unknown', 8000))) throw new Error('not connected')
    if (conn.get().tradeKey === 'setup') await setUpTradeKey()
  }
  // stages options no screen has asked quotes for: "SYMBOL,-SYMBOL", a minus sells
  const leg = p.get('leg')
  if (leg) {
    const option = (symbol: string) => ({ symbol, streamerSymbol: occToStreamer(symbol) ?? symbol, instrumentType: 'Equity Option' as const, multiplier: 100 })
    const draft = leg.split(',').reduce((d, x) => stageLeg(d, option(x.replace(/^-/, '')), x.startsWith('-') ? 'sell' : 'buy', true), emptyDraft())
    newTicket({ ...draft, limit: 10 })
  }
  const l = p.get('lock')
  if (l === '0' || l === '1') {
    settings.set((s) => ({ ...s, lockOnOpen: l === '1' }))
    if (l === '1') lockNow()
    else lock.set({ locked: false, prompting: false })
  }
  // locks later, when what the test opened meanwhile is over the desk
  const lockIn = Number(p.get('lockin'))
  if (lockIn > 0) setTimeout(lockNow, lockIn)
}

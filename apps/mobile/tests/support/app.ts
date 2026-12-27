// Helpers for driving the app in `one test --target ios`.
import { spawnSync } from 'node:child_process'
import { open } from 'one/test'
import type { Tab } from '../../lib/nav'

type App = Awaited<ReturnType<typeof open>>

/** Poll `fn` while the app runs (advances the clock between checks). */
export async function until(app: App, fn: () => Promise<boolean>, what: string, ms = 15_000, seen?: () => string): Promise<void> {
  if (process.env.TD_TEST_LOG) console.log(`… ${what}`)
  const t0 = Date.now()
  for (;;) {
    if (await fn().catch(() => false)) return
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}${seen ? `, saw ${seen()}` : ''}`)
    await app.clock.advance(250)
  }
}

export const exists = (app: App, id: string) => async () => (await app.getByTestId(id).count()) > 0
export const shows = (app: App, text: string) => async () => (await app.getByText(text).count()) > 0

/** Go to a tab as a person does, with the system's tab bar, and wait for its page. */
export async function openTab(app: App, tab: Tab): Promise<void> {
  await app.getByTestId(`tab-${tab}`).tap()
  await until(app, exists(app, `page-${tab}`), `the ${tab} tab`)
}

/** Open the menu of a button in the navigation bar or on a page, by the button's spoken name, and pick one of its items. */
export async function pickInMenu(app: App, button: string, item: string): Promise<void> {
  await app.getByRole('button', { name: button }).tap()
  await until(app, async () => (await app.getByRole('menuitem', { name: item }).count()) > 0 || (await app.getByText(item).count()) > 0, `${item} in ${button}`)
  await app.clock.advance(400)
  const named = app.getByRole('menuitem', { name: item })
  await ((await named.count()) > 0 ? named : app.getByText(item)).tap()
  await app.clock.advance(600)
}

/** Type into a field, then let the number pad come up and the buttons move above it, as a person would. */
export async function type(app: App, id: string, text: string): Promise<void> {
  await app.getByTestId(id).fill(text)
  await app.clock.advance(800)
}

/** Swipe the ticket's form down (or up): taps reach only what is in view, and on the folded Duo its prices start under Review. */
export async function scrollTicket(app: App, to: 'down' | 'up'): Promise<void> {
  const locator = app.getByTestId('ticket-scroll')
  const [from, end] = to === 'down' ? [150, 30] : [30, 190]
  await app.clock.advance(500)
  await app.swipe({ locator, x: 60, y: from }, { locator, x: 60, y: end })
  await app.clock.advance(1500)
}

/** Apply a fixture (see routes/fixture.tsx) and wait until it is done. */
export async function fixture(params: Record<string, string>): Promise<App> {
  const q = new URLSearchParams(params).toString()
  const app = await open(`/fixture?${q}`)
  await until(
    app,
    async () => {
      const t = await app.getByTestId('fixture-status').text().catch(() => '')
      if (t.includes('error')) throw new Error(t)
      return t.includes('done') || (await app.getByTestId('fixture-status').count()) === 0
    },
    `fixture ${q}`,
    30_000
  )
  await app.clock.advance(800)
  return app
}

export async function layoutMode(app: App): Promise<string> {
  return (await app.getByTestId('layout-mode').text()).trim()
}

/** Apply more fixtures inside the running app (the iOS runner allows one open() per test). */
export async function refixture(app: App, params: Record<string, string>): Promise<void> {
  const q = new URLSearchParams(params).toString()
  await app.getByTestId('fixture-cmd').fill(`${q};`)
  let t = 'nothing'
  await until(
    app,
    async () => {
      t = 'no control'
      t = await app.getByTestId('fixture-result').text()
      if (t.startsWith('error')) throw new Error(t)
      return t === `done ${q}`
    },
    `refixture ${q}`,
    15_000,
    () => t
  )
  await app.clock.advance(500)
}

/** Open a link as iOS does from the Camera, a message or a web page: the app is running, and is not started again. */
export function openLink(url: string): void {
  const at = process.argv.indexOf('--device')
  const device = process.env.TD_TEST_DEVICE ?? (at > 0 ? process.argv[at + 1] : undefined) ?? 'booted'
  const r = spawnSync('xcrun', ['simctl', 'openurl', device, url], { encoding: 'utf8' })
  if (r.status !== 0) throw new Error(`could not open ${url}: ${r.stderr || r.stdout}`)
}

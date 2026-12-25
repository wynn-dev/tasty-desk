import { pathToFileURL } from 'node:url'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const switches = new Set<string>()
const app = { isPackaged: false, commandLine: { hasSwitch: (name: string) => switches.has(name) } }
vi.mock('electron', () => ({ app }))

const { debuggerRequested, devRendererUrl, isOwnPage, startupPairingLink } = await import('../src/main/release')

describe('a release build takes no developer switches', () => {
  beforeEach(() => {
    app.isPackaged = true
    switches.clear()
    vi.unstubAllEnvs()
  })

  it('does not start with a remote debugger asked for', () => {
    expect(debuggerRequested()).toBe(false)
    for (const name of ['remote-debugging-port', 'remote-debugging-pipe']) {
      switches.clear()
      switches.add(name)
      expect(debuggerRequested(), name).toBe(true)
      // Development and the end-to-end tests run through it.
      app.isPackaged = false
      expect(debuggerRequested(), name).toBe(false)
      app.isPackaged = true
    }
  })

  it('loads its own files, whatever ELECTRON_RENDERER_URL says', () => {
    vi.stubEnv('ELECTRON_RENDERER_URL', 'http://localhost:5173/')
    expect(devRendererUrl()).toBeUndefined()
    app.isPackaged = false
    expect(devRendererUrl()).toBe('http://localhost:5173/')
    vi.stubEnv('ELECTRON_RENDERER_URL', '')
    expect(devRendererUrl()).toBeUndefined()
  })

  it('keeps its server, whatever TASTY_DESK_PAIR says; a first pairing still works', () => {
    expect(startupPairingLink(false)).toBeUndefined()
    vi.stubEnv('TASTY_DESK_PAIR', 'tastydesk://pair?x')
    expect(startupPairingLink(true)).toBeUndefined()
    expect(startupPairingLink(false)).toBe('tastydesk://pair?x')
    // Development, the tests and the benchmark pair again from it.
    app.isPackaged = false
    expect(startupPairingLink(true)).toBe('tastydesk://pair?x')
  })
})

describe('the window stays on the app’s own page', () => {
  const page = '/Applications/Tasty Desk.app/Contents/Resources/app.asar/out/renderer/index.html'
  const own = pathToFileURL(page).href

  it('allows the page itself, as Chromium or Node writes its address', () => {
    expect(own).toContain('Tasty%20Desk.app')
    for (const url of [own, `${own}#panel`, `${own}?a=1`, own.replace('%20', ' '), own.replace('/out/', '/out/../out/')]) expect(isOwnPage(url, page), url).toBe(true)
  })

  it('refuses any other file and any other address', () => {
    for (const url of [
      'file:///Users/me/Downloads/page.html',
      own.replace('index.html', 'other.html'),
      `${own}/`,
      `${own}/../other.html`,
      own.replace('file:///', 'file://example.com/'),
      own.replace('file:', 'http:'),
      'https://example.com/',
      'about:blank',
      'javascript:void 0',
      'data:text/html,hello',
      'not a url',
      ''
    ])
      expect(isOwnPage(url, page), url).toBe(false)
  })

  it('in development, allows only the dev server’s page', () => {
    const dev = 'http://localhost:5173'
    for (const url of ['http://localhost:5173/', 'http://localhost:5173/?t=1#x']) expect(isOwnPage(url, dev), url).toBe(true)
    for (const url of ['http://localhost:5174/', 'https://localhost:5173/', 'http://localhost:5173/other.html', 'http://localhost:5173.example.com/', 'http://example.com/', own, 'file:///etc/hosts'])
      expect(isOwnPage(url, dev), url).toBe(false)
  })
})

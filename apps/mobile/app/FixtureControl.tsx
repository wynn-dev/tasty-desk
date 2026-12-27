// Test builds only: change fixtures without reopening the app (one open() per
// test on iOS). A sheet covers what lies under it, so the controls stand in the
// one on top, and what they were told and answered outlives the move.
import { One } from 'one'
import { useEffect } from 'react'
import { openSheets, uncovered, type OpenSheet } from '../lib/answers'
import { applyFixture } from '../lib/fixtures'
import type { LayoutInput } from '../lib/layout'
import { ui } from '../lib/state'
import { createStore, useStore } from '../lib/store'
import { auditing } from '../lib/testing'
import { forcedText, measuredText } from '../lib/textScale'
import { auditScreen } from './audit'
import { useWindowShape } from './reserve'

/** The field has the keyboard up, over the bar, and sheets make room for it: a screen is read once it is down again. */
async function read(shape: LayoutInput): Promise<string> {
  One.Keyboard.dismiss()
  await new Promise((resolve) => setTimeout(resolve, 600))
  return auditScreen(shape).join(' | ') || 'readable'
}

const command = createStore('')
const result = createStore('idle')

/** `sheet`: the open one it stands in; none in the app under them. */
export function FixtureControl({ sheet }: { sheet?: OpenSheet }) {
  const cmd = useStore(command)
  const run = (what: string) => {
    result.set('running')
    // `audit` answers with what cannot be read on the screen now (lib/audit.ts)
    const done = what === 'audit' ? read(shape) : applyFixture(new URLSearchParams(what)).then(() => `done ${what}`)
    done.then((r) => result.set(r)).catch((e) => result.set(`error ${(e as Error).message}`))
  }
  const said = useStore(result)
  // a command ends in ";" and needs no button: a sheet moves for the keyboard, and a tap on one could miss it
  const typed = (text: string) => {
    command.set(text)
    if (text.endsWith(';')) run(text.slice(0, -1))
  }
  const here = useStore(openSheets, (open) => uncovered(open, sheet))
  const shape = useWindowShape()
  // the next test starts in this same process: one that says what the last one said has to be heard too
  useEffect(() => {
    if (sheet) return
    return () => {
      command.set('')
      result.set('idle')
    }
  }, [])
  const watching = useStore(auditing)
  useEffect(() => {
    if (!watching || !here) return
    let last = ''
    const t = setInterval(() => {
      let found: string[]
      try {
        found = auditScreen(shape)
      } catch (e) {
        found = [`failed: ${(e as Error).message}`]
      }
      const now = `AUDIT ${shape.width}x${shape.height} text ${forcedText.get() ?? measuredText.get()} ${ui.get().tab}: ${found.length ? `\n  ${found.join('\n  ')}` : 'readable'}`
      if (now !== last) console.log((last = now))
    }, 1500)
    return () => clearInterval(t)
  }, [watching, here, shape])
  // mid-left edge: away from the status bar (system touches) and the tab bar.
  // Keep the controls hittable by the simulator runner without painting them.
  const tiny = {
    position: 'absolute', width: 14, height: 14, opacity: 0.02, fontSize: 1, zIndex: 100,
    backgroundColor: 'transparent', color: 'transparent', padding: 0, border: 0
  } as const
  if (!here) return null
  return (
    <div data-audit="skip" style={{ position: 'absolute', left: 0, top: sheet ? 60 : 300 }}>
      <input data-testid="fixture-cmd" aria-label="fixture" value={cmd} onChange={(e) => typed((e.target as HTMLInputElement).value)} style={{ ...tiny, left: 0, top: 0 }} />
      <button type="button" data-testid="fixture-result" style={{ ...tiny, left: 0, top: 40 }}>
        {said}
      </button>
    </div>
  )
}

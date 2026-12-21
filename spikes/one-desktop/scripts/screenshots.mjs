#!/usr/bin/env node
// Captures the One app's windows into docs/ (dark theme, live synthetic data):
//   one-window-1.png, one-window-2.png  the two-window bench workload
//   one-docking.png, one-popout.png     TD_DEMO=dock: nested splits + tabs, and a popped-out panel
// Needs a build (`one build --target macos`) and Screen Recording permission for the terminal.
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

const here = dirname(new URL(import.meta.url).pathname)
const spike = resolve(here, '..')
const docs = join(spike, 'docs')
mkdirSync(docs, { recursive: true })
const app = join(spike, '.one/native/macos/one-desktop.app/Contents/MacOS/One')
const winlist = join(tmpdir(), 'td-winlist')
if (!existsSync(winlist)) execFileSync('swiftc', ['-O', join(here, 'winlist.swift'), '-o', winlist], { stdio: 'inherit' })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function capture(env, names, waitMs = 7000) {
  const child = spawn(app, [], { env: { ...process.env, ...env }, stdio: 'ignore' })
  await sleep(waitMs)
  const wins = JSON.parse(execFileSync(winlist, [String(child.pid)], { encoding: 'utf8' })).sort((a, b) => a.id - b.id)
  for (let i = 0; i < names.length && i < wins.length; i++) {
    const out = join(docs, names[i])
    execFileSync('screencapture', ['-x', '-o', '-l', String(wins[i].id), out])
    execFileSync('sips', ['-Z', '1800', out], { stdio: 'ignore' })
    console.log(`wrote ${out} (${wins[i].name}, ${wins[i].bounds.Width}×${wins[i].bounds.Height} pt)`)
  }
  child.kill('SIGTERM')
  await sleep(1000)
}

await capture({}, ['one-window-1.png', 'one-window-2.png'])
await capture({ TD_DEMO: 'dock' }, ['one-docking.png', 'one-popout.png'])

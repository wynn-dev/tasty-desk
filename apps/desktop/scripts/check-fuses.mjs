#!/usr/bin/env node
// Fails unless a built app has the Electron fuses a release needs (electron-builder.yml sets them).
// Usage: node scripts/check-fuses.mjs "<Tasty Desk.app, or the executable of a Linux build>"
import fuses from '@electron/fuses'

const { FuseV1Options, getCurrentFuseWire } = fuses
const WANTED = {
  RunAsNode: false,
  EnableNodeOptionsEnvironmentVariable: false,
  EnableNodeCliInspectArguments: false,
  EnableEmbeddedAsarIntegrityValidation: true,
  OnlyLoadAppFromAsar: true
}
// A fuse is one byte in the Electron binary: '1' on, '0' off.
const STATE = { 49: 'on', 48: 'off' }

const app = process.argv[2]
if (!app) {
  console.error('Usage: check-fuses.mjs <built app>')
  process.exit(2)
}
const wire = await getCurrentFuseWire(app)
let wrong = 0
for (const [name, on] of Object.entries(WANTED)) {
  const state = STATE[wire[FuseV1Options[name]]] ?? 'missing'
  const ok = state === (on ? 'on' : 'off')
  if (!ok) wrong++
  console.log(`fuse ${name}: ${state}${ok ? '' : ` (must be ${on ? 'on' : 'off'})`}`)
}
if (wrong) {
  console.error(`${wrong} of ${Object.keys(WANTED).length} fuses are wrong in ${app}`)
  process.exit(1)
}

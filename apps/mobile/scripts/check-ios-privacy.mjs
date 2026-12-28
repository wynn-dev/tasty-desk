import { deepStrictEqual } from 'node:assert'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'

const app = process.argv[2]
if (!app) throw new Error('Missing iOS app bundle')
const file = join(app, 'PrivacyInfo.xcprivacy')
execFileSync('plutil', ['-lint', file], { stdio: 'inherit' })
const manifest = JSON.parse(execFileSync('plutil', ['-convert', 'json', '-o', '-', file], { encoding: 'utf8' }))

// Check the declarations independently of the source plist, including the reason for each API.
const access = (category, reason) => ({
  NSPrivacyAccessedAPIType: `NSPrivacyAccessedAPICategory${category}`,
  NSPrivacyAccessedAPITypeReasons: [reason]
})
manifest.NSPrivacyAccessedAPITypes.sort((a, b) => a.NSPrivacyAccessedAPIType.localeCompare(b.NSPrivacyAccessedAPIType))
deepStrictEqual(manifest, {
  NSPrivacyTracking: false,
  NSPrivacyTrackingDomains: [],
  NSPrivacyCollectedDataTypes: [],
  NSPrivacyAccessedAPITypes: [
    access('FileTimestamp', 'C617.1'), // One.Storage reads the size of its private log
    access('SystemBootTime', '35F9.1'), // elapsed time for touches, drags and One's timers
    access('UserDefaults', 'CA92.1') // One reads app-local launch preferences
  ]
})

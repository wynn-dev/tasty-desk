import { expect, it } from 'vitest'
import { pairingError } from '../app/PairingError'

it.each([
  ['Wrong or expired pairing code', 'new one'],
  ['Could not reach the server', 'Server not found'],
  ['This server uses a self-signed certificate.', 'trusted certificate'],
  ['The Internet connection appears to be offline.', 'No connection'],
  ['This device was revoked', 'removed from the server'],
  ['Invalid URL', 'server address'],
  ['Pairing link has no valid code', 'Pairing link has no valid code'],
  ['Server is full', 'Server is full']
])('makes the reason for a failed pairing clear: %s', (reason, words) => {
  expect(pairingError(reason)).toContain(words)
})

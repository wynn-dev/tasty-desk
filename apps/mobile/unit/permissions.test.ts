import { expect, it } from 'vitest'
import { permissionWords, readOnlyWords } from '../lib/permissions'

it('describes granted capabilities without offering unavailable actions', () => {
  expect(permissionWords(['trade', 'read', 'preview'])).toBe('Can view accounts. Can preview and place orders.')
  expect(permissionWords(['read', 'preview', 'trade', 'modify', 'admin'])).toBe('Can view accounts and manage devices. Can preview, place, change and cancel orders.')
  expect(permissionWords(['trade', 'modify'])).toBe('Can cancel orders.')
  expect(permissionWords(['read', 'preview'])).toBe('Can view accounts. Can preview orders.')
  expect(permissionWords(['read', 'trade'])).toBe('Can view accounts. Can approve agent trades.')
  expect(permissionWords(['preview', 'modify'])).toBe('Can preview, change and cancel orders.')
  expect(permissionWords([])).toBe('No access granted.')
})

it('read-only: stops every device, and says when this one cannot undo it', () => {
  const without = readOnlyWords(['read', 'preview', 'trade', 'modify']).join(' ')
  expect(without).toMatch(/every device on this server/)
  expect(without).toMatch(/cannot turn it off again/)
  const admin = readOnlyWords(['read', 'admin']).join(' ')
  expect(admin).toMatch(/every device on this server/)
  expect(admin).not.toMatch(/cannot turn it off/)
})

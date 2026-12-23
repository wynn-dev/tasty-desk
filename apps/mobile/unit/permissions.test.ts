import { expect, it } from 'vitest'
import { permissionWords, readOnlyWords } from '../lib/permissions'

it('says what the device may do and what it may not', () => {
  expect(permissionWords(['trade', 'read', 'preview'])).toEqual({ has: 'read, preview, trade', not: 'not modify, admin' })
  expect(permissionWords(['read', 'preview', 'trade', 'modify', 'admin'])).toEqual({ has: 'read, preview, trade, modify, admin', not: undefined })
  expect(permissionWords([]).has).toBe('none')
})

it('read-only: stops every device, and says when this one cannot undo it', () => {
  const without = readOnlyWords(['read', 'preview', 'trade', 'modify']).join(' ')
  expect(without).toMatch(/every device on this server/)
  expect(without).toMatch(/cannot turn it off again/)
  const admin = readOnlyWords(['read', 'admin']).join(' ')
  expect(admin).toMatch(/every device on this server/)
  expect(admin).not.toMatch(/cannot turn it off/)
})

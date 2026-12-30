import type { DevicePermission } from '@tasty-desk/core/types'
import { expect, it } from 'vitest'
import type { Conn } from '../lib/conn'
import { tradeGate } from '../lib/gate'

const phone = (permissions: DevicePermission[], more: Partial<Conn> = {}) => tradeGate({ pairing: {}, state: 'ready', tradeKey: 'ready', device: { id: 'dev_1', permissions }, status: { env: 'production', hasCredentials: true, api: 'connected' }, ...more } as Conn)

it('a phone that can send but not cancel says which permission is missing, and the command', () => {
  const g = phone(['read', 'preview', 'trade'])
  expect(g).toMatchObject({ canTrade: true, canModify: false, reason: undefined })
  expect(g.modifyReason).toBe('This device cannot change or cancel orders: it does not have the "modify" permission. On the server: tdsrv devices grant dev_1 modify')
})

it('the command that turns trading on turns cancelling on too', () => {
  expect(phone(['read', 'preview']).reason).toMatch(/grant dev_1 trade modify$/)
  expect(phone(['read', 'modify'])).toMatchObject({ canPreview: false, canTrade: false, canModify: true, reason: expect.stringMatching(/You can cancel orders.*grant dev_1 preview trade$/) })
  // one that can preview and cancel already is asked for trade alone
  expect(phone(['read', 'preview', 'modify'])).toMatchObject({ canModify: true, modifyReason: undefined, reason: expect.stringMatching(/grant dev_1 trade$/) })
})

it('on the simulator, whose devices are its own, every grant command says so', () => {
  const onSim = (permissions: DevicePermission[], more = {}) => phone(permissions, { status: { env: 'mock', hasCredentials: true, api: 'connected', ...more } as Conn['status'] })
  expect(onSim(['read', 'preview', 'trade']).modifyReason).toMatch(/grant dev_1 modify --simulator$/)
  expect(onSim(['read', 'preview']).reason).toMatch(/grant dev_1 trade modify --simulator$/)
  expect(onSim(['read', 'preview', 'modify']).reason).toMatch(/grant dev_1 trade --simulator$/)
  expect(onSim(['read'], { readOnly: true }).previewReason).toMatch(/grant dev_1 preview --simulator$/)
  // and only there
  for (const g of [phone(['read']), phone(['read', 'trade'])]) expect(`${g.reason} ${g.modifyReason} ${g.previewReason}`).not.toContain('--simulator')
})

it('no reason is given while there is none, and never is cancelling off without one', () => {
  expect(phone(['read', 'preview', 'trade', 'modify'])).toMatchObject({ canTrade: true, canModify: true, reason: undefined, modifyReason: undefined })
  for (const permissions of [['read'], ['read', 'trade'], ['read', 'trade', 'modify']] as DevicePermission[][])
    for (const more of [{}, { state: 'failed' }, { tradeKey: 'setup' }, { status: { env: 'production', hasCredentials: true, api: 'connected', readOnly: true } }] as Partial<Conn>[]) {
      const g = phone(permissions, more)
      expect(!!g.modifyReason).toBe(!g.canModify)
    }
})

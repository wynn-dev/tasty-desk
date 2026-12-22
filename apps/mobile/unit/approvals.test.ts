import type { AgentApproval } from '@tasty-desk/core/types'
import { expect, it } from 'vitest'
import { aside, setAside, toShow } from '../lib/approvals'
import { tradeKeyReason } from '../lib/gate'
import type { Conn } from '../lib/conn'

const ask = (id: string) => ({ id }) as AgentApproval

it('a request put aside stays away until this phone can approve it, and hides no other', () => {
  setAside('a')
  setAside('a')
  expect(aside.get()).toEqual(['a'])
  const list = [ask('a'), ask('b')]
  expect(toShow(list, aside.get(), false).map((x) => x.id)).toEqual(['b'])
  expect(toShow(list, aside.get(), true).map((x) => x.id)).toEqual(['a', 'b'])
})

it('says where the trade key is turned on, by the names Settings shows', () => {
  expect(tradeKeyReason({ tradeKey: 'setup' } as Conn)).toContain('Settings › This iPhone › Trade key')
  expect(tradeKeyReason({ tradeKey: 'ready' } as Conn)).toBeUndefined()
})

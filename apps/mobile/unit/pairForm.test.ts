import { expect, it } from 'vitest'
import { pairWith } from '../lib/pairForm'

it('a scanned link pairs with its own server, whatever was typed before', () => {
  const typed = { manual: true, link: '', url: 'https://old.example.com', code: 'AAAAA-AAAAA', name: 'iPhone' }
  const link = 'tastydesk://pair?url=https%3A%2F%2Fnew.example.com&code=BBBBB-BBBBB'
  expect(pairWith(typed, link)).toEqual({ link, name: 'iPhone' })
  expect(pairWith({ ...typed, url: '', code: '' }, link)).toEqual({ link, name: 'iPhone' })
  expect(pairWith(typed)).toEqual({ url: typed.url, code: typed.code, name: 'iPhone' })
  expect(pairWith({ ...typed, manual: false, link })).toEqual({ link, name: 'iPhone' })
})

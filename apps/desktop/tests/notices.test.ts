import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { thirdPartyNotices } from '../../../scripts/notices'

let dir: string
beforeEach(() => void (dir = mkdtempSync(join(tmpdir(), 'notices-'))))
afterEach(() => rmSync(dir, { recursive: true, force: true }))

/** An installed library; returns one of its files. */
function library(name: string, version: string, files: Record<string, string>) {
  const at = join(dir, version, 'node_modules', name)
  mkdirSync(at, { recursive: true })
  for (const [file, text] of Object.entries({ 'package.json': JSON.stringify({ name, version, license: 'MIT' }), ...files })) writeFileSync(join(at, file), text)
  return join(at, 'dist', 'index.js')
}

it('gives every bundled library’s licence once per version, and none for our own code', () => {
  const text = thirdPartyNotices('App', [
    library('@scope/b', '1.0.0', { 'LICENCE.md': 'text of b' }),
    library('a', '1.0.0', { LICENSE: 'text of a1', NOTICE: 'notice of a1' }),
    library('a', '1.0.0', {}),
    library('a', '2.0.0', { 'license.txt': 'text of a2' }),
    join(import.meta.dirname, '../src/main/index.ts')
  ])
  expect(text.split('\n').filter((l) => /^\S+@\d/.test(l))).toEqual(['@scope/b@1.0.0', 'a@1.0.0', 'a@2.0.0'])
  for (const part of ['text of b', 'text of a1', 'notice of a1', 'text of a2']) expect(text.split(part)).toHaveLength(2)
})

it('fails on a library without a licence text, unless it is listed with a reason', () => {
  const files = [library('bare', '1.0.0', { LICENSE: ' \n' })]
  expect(() => thirdPartyNotices('App', files)).toThrow(/no licence text in bare@1\.0\.0/)
  expect(thirdPartyNotices('App', files, { 'bare@1.0.0': 'the author put it in the public domain' })).toContain('Licence: MIT. No licence text is included: the author put it in the public domain')
})

it('fails on a file it cannot place', () => {
  expect(() => thirdPartyNotices('App', ['\0unknown/helper.js'])).toThrow(/cannot tell which library/)
})

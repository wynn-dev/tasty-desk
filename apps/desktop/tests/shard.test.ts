import { describe, expect, it } from 'vitest'
import type { FullConfig, Suite, TestCase, TestRun } from '@playwright/test/reporter'
import RoundRobinShardReporter, { applyRoundRobinShard } from '../e2e/shard'

type Mode = 'serial' | 'parallel' | 'default'

function makeTest(id: string, parent: FakeSuite, expectedStatus: TestCase['expectedStatus'] = 'passed'): FakeTest {
  const t: FakeTest = { type: 'test', id, title: id, parent, expectedStatus }
  parent.tests.push(t)
  parent._entries.push(t)
  return t
}

interface FakeTest {
  type: 'test'
  id: string
  title: string
  parent: FakeSuite
  expectedStatus: TestCase['expectedStatus']
}

interface FakeSuite {
  type: Suite['type']
  title: string
  parent?: FakeSuite
  mode: Mode
  suites: FakeSuite[]
  tests: FakeTest[]
  _entries: Array<FakeTest | FakeSuite>
  entries(): Array<FakeTest | FakeSuite>
  allTests(): FakeTest[]
}

function makeSuite(type: Suite['type'], title: string, mode: Mode, parent?: FakeSuite): FakeSuite {
  const s: FakeSuite = {
    type,
    title,
    parent,
    mode,
    suites: [],
    tests: [],
    _entries: [],
    entries: () => [...s._entries],
    allTests: () => [...s.tests, ...s.suites.flatMap((c) => c.allTests())]
  }
  if (parent) {
    parent.suites.push(s)
    parent._entries.push(s)
  }
  return s
}

function buildTree() {
  const root = makeSuite('root', '', 'default')
  const project = makeSuite('project', '', 'parallel', root)

  // Out-of-order files to verify deterministic sorting across platforms.
  const z = makeSuite('file', 'z.spec.ts', 'parallel', project)
  for (let i = 0; i < 6; i++) makeTest(`z:${i}`, z)

  const a = makeSuite('file', 'a.spec.ts', 'parallel', project)
  for (let i = 0; i < 10; i++) makeTest(`a:${i}`, a)
  const nested = makeSuite('describe', 'group', 'parallel', a)
  for (let i = 0; i < 3; i++) makeTest(`a:g:${i}`, nested)

  const serial = makeSuite('file', 'serial.spec.ts', 'serial', project)
  for (let i = 0; i < 5; i++) makeTest(`serial:${i}`, serial)

  const skipped = makeSuite('file', 'live.spec.ts', 'parallel', project)
  makeTest('live:0', skipped, 'skipped')

  const small = makeSuite('file', 'one.spec.ts', 'parallel', project)
  makeTest('one:0', small)

  return root
}

function runShard(current: number, total: number) {
  const root = buildTree()
  let skippedBuiltIn = false
  const testRun = {
    mode: (s: FakeSuite) => s.mode,
    skipSharding: () => {
      skippedBuiltIn = true
    },
    exclude: (target: FakeSuite | FakeTest) => {
      const p = target.parent!
      if (target.type === 'test') p.tests = p.tests.filter((t) => t !== target)
      else p.suites = p.suites.filter((s) => s !== target)
      p._entries = p._entries.filter((e) => e !== target)
    }
  } as unknown as TestRun

  applyRoundRobinShard({ current, total }, root as unknown as Suite, testRun)
  return { root, skippedBuiltIn, ids: root.allTests().map((t) => t.id), files: root.suites[0].suites.map((f) => f.title) }
}

describe('RoundRobinShardReporter', () => {
  it('partitions every test across shards with no drops or duplicates and keeps serial files intact', () => {
    const allIds = buildTree().allTests().map((t) => t.id)
    for (const total of [3, 4]) {
      const shards = Array.from({ length: total }, (_, i) => runShard(i + 1, total))
      expect(shards.every((s) => s.skippedBuiltIn)).toBe(true)

      const seen = shards.flatMap((s) => s.ids)
      expect(seen).toHaveLength(allIds.length)
      expect(new Set(seen)).toEqual(new Set(allIds))

      // Serial file stays whole in one shard.
      const serialOwners = shards.filter((s) => s.ids.some((id) => id.startsWith('serial:')))
      expect(serialOwners).toHaveLength(1)
      expect(serialOwners[0].ids.filter((id) => id.startsWith('serial:'))).toEqual([
        'serial:0',
        'serial:1',
        'serial:2',
        'serial:3',
        'serial:4'
      ])

      // Every parallel file is spread evenly across every shard.
      for (const prefix of ['a:', 'z:']) {
        const counts = shards.map((s) => s.ids.filter((id) => id.startsWith(prefix)).length)
        expect(Math.max(...counts) - Math.min(...counts)).toBeLessThanOrEqual(1)
      }

      // Parallel active counts stay within 1 across all shards.
      const parallelCounts = shards.map((s) => s.ids.filter((id) => id !== 'live:0' && !id.startsWith('serial:')).length)
      expect(Math.max(...parallelCounts) - Math.min(...parallelCounts)).toBeLessThanOrEqual(1)

      // Empty files are pruned (one.spec.ts only appears in the single shard that runs it).
      expect(shards.filter((s) => s.files.includes('one.spec.ts'))).toHaveLength(1)
    }
  })

  it('does nothing when --shard is not set', async () => {
    const reporter = new RoundRobinShardReporter()
    expect(reporter.printsToStdio()).toBe(false)
    const root = buildTree()
    let touched = false
    const testRun = {
      skipSharding: () => (touched = true),
      exclude: () => (touched = true)
    } as unknown as TestRun
    await reporter.preprocess({ config: { shard: null } as unknown as FullConfig, suite: root as unknown as Suite, testRun })
    expect(touched).toBe(false)
  })
})

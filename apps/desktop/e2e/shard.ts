import type { FullConfig, Reporter, Suite, TestCase, TestRun } from '@playwright/test/reporter'

interface Unit {
  target: Suite | TestCase
  active: number
  serial: boolean
}

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

function collect(suite: Suite, testRun: TestRun, units: Unit[]): void {
  // Keep serial/default suites intact in one shard (e.g. volsurface.spec.ts shares one app across tests).
  if (suite.type !== 'root' && suite.type !== 'project' && testRun.mode(suite) !== 'parallel') {
    const tests = suite.allTests()
    if (tests.length > 0) {
      units.push({ target: suite, active: tests.filter((t) => t.expectedStatus !== 'skipped').length, serial: true })
    }
    return
  }
  const entries = suite.type === 'project' ? [...suite.suites].sort((a, b) => cmp(a.title, b.title)) : suite.entries()
  for (const entry of entries) {
    if (entry.type === 'test') {
      units.push({ target: entry, active: entry.expectedStatus === 'skipped' ? 0 : 1, serial: false })
    } else {
      collect(entry, testRun, units)
    }
  }
}

function pruneEmpty(suite: Suite, testRun: TestRun): void {
  for (const child of [...suite.suites]) {
    pruneEmpty(child, testRun)
    if (child.tests.length === 0 && child.suites.length === 0) testRun.exclude(child)
  }
}

/**
 * Deals test units across shards round-robin instead of Playwright's default contiguous
 * alphabetical slices, so large or slow files are spread evenly across every shard.
 */
export function applyRoundRobinShard(shard: NonNullable<FullConfig['shard']>, suite: Suite, testRun: TestRun): void {
  testRun.skipSharding()
  const units: Unit[] = []
  for (const projectSuite of suite.suites) collect(projectSuite, testRun, units)

  const counts = new Array<number>(shard.total).fill(0)
  const want = shard.current - 1

  // Deal parallel tests round-robin so every parallel file is split evenly across all shards.
  let next = 0
  for (const unit of units) {
    if (unit.serial) continue
    const pick = next % shard.total
    if (unit.active > 0) {
      next++
      counts[pick] += unit.active
    }
    if (pick !== want) testRun.exclude(unit.target)
  }

  // Place whole serial suites (largest first) into whichever shard currently has the fewest active tests.
  const serials = units.filter((u) => u.serial).sort((a, b) => b.active - a.active)
  for (const unit of serials) {
    let pick = 0
    for (let i = 1; i < counts.length; i++) {
      if (counts[i] < counts[pick]) pick = i
    }
    counts[pick] += unit.active
    if (pick !== want) testRun.exclude(unit.target)
  }

  for (const projectSuite of suite.suites) pruneEmpty(projectSuite, testRun)
}

export default class RoundRobinShardReporter implements Reporter {
  printsToStdio(): boolean {
    return false
  }

  async preprocess({ config, suite, testRun }: { config: FullConfig; suite: Suite; testRun: TestRun }): Promise<void> {
    if (!config.shard) return
    applyRoundRobinShard(config.shard, suite, testRun)
  }
}

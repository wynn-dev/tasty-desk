import { execFileSync, spawn } from 'node:child_process'
import { loadavg } from 'node:os'
import { createInterface } from 'node:readline'

const device = process.env.UDID ?? process.env.FLEETD_MAC_SIM
const count = Number(process.env.N ?? 6)
const port = process.env.TD_SIM_PORT
if (!device) throw new Error('Set UDID to a paired simulator')
if (!Number.isSafeInteger(count) || count < 1) throw new Error('N must be a positive integer')

function checkLoad() {
  const processes = execFileSync('ps', ['-Ao', 'comm=,args='], { encoding: 'utf8' })
  const building = processes.split('\n').some(line =>
    /^\s*\S*\/(swiftc|swift-frontend|clang|ld|xcodebuild|one)\s/.test(line) && !line.includes('test-without-building'))
  if (building) {
    throw new Error('Build in progress; discard this run')
  }
  return loadavg().map(value => value.toFixed(2))
}

function connectionCount(pid) {
  const args = ['-nP', '-a', '-p', pid, `-iTCP:${port}`, '-sTCP:ESTABLISHED', '-Ff']
  const files = execFileSync('lsof', args, { encoding: 'utf8' })
  return files.match(/^f/gm)?.length ?? 0
}

const stream = spawn('xcrun', ['simctl', 'spawn', device, 'log', 'stream', '--style', 'compact', '--predicate',
  'process == "TastyDesk" AND eventMessage CONTAINS "TDPERF"'])
const lines = createInterface({ input: stream.stdout })
const timeout = setTimeout(() => stream.kill(), 15000)
let run = 0
let pid
let load
try {
  for await (const line of lines) {
    if (pid) {
      const match = line.match(/TDPERF (\{.*\})/)
      if (!match || !line.includes(`TastyDesk[${pid}:`)) continue
      const marks = JSON.parse(match[1])
      if (!marks.firstLive || !marks.firstContent) continue
      if (marks.base !== 'process') throw new Error('Missing native start time')
      const endLoad = checkLoad()
      const sockets = port ? connectionCount(pid) : undefined
      console.log(JSON.stringify({ run, load, endLoad, sockets, ...marks }))
      if (port && sockets !== 1) throw new Error(`Expected one tdsrv connection, got ${sockets}`)
      if (run >= count) break
    }
    load = checkLoad()
    const args = ['simctl', 'launch', '--terminate-running-process', device, 'dev.wynn.tastydesk']
    pid = execFileSync('xcrun', args, { encoding: 'utf8' }).trim().split(': ').pop()
    run++
    timeout.refresh()
  }
  if (stream.killed || run !== count) throw new Error('Missing marks: check simulator pairing, tdsrv and its rate limit')
} finally {
  clearTimeout(timeout)
  stream.kill()
}

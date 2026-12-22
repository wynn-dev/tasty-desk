import { execFileSync, spawn } from 'node:child_process'
import { loadavg } from 'node:os'
import { createInterface } from 'node:readline'

const device = process.env.UDID ?? process.env.FLEETD_MAC_SIM
if (!device) throw new Error('Set UDID to a paired simulator')

function checkLoad() {
  const processes = execFileSync('ps', ['-Ao', 'comm=,args='], { encoding: 'utf8' })
  if (processes.split('\n').some(line => /\/(swiftc|swift-frontend|clang|ld|xcodebuild|one)\s/.test(line) && !line.includes('test-without-building'))) {
    throw new Error('Build in progress; discard this run')
  }
  return loadavg().map(value => value.toFixed(2))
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
      const sockets = process.env.TD_SIM_PORT && execFileSync('lsof', ['-nP', '-a', '-p', pid, `-iTCP:${process.env.TD_SIM_PORT}`, '-sTCP:ESTABLISHED', '-Ff'], { encoding: 'utf8' }).match(/^f/gm)?.length
      console.log(JSON.stringify({ run, load, endLoad, sockets, ...marks }))
      if (process.env.TD_SIM_PORT && sockets !== 1) throw new Error(`Expected one tdsrv connection, got ${sockets}`)
      if (run >= Number(process.env.N ?? 6)) break
    }
    load = checkLoad()
    pid = execFileSync('xcrun', ['simctl', 'launch', '--terminate-running-process', device, 'dev.wynn.tastydesk'], { encoding: 'utf8' }).trim().split(': ').pop()
    run++
    timeout.refresh()
  }
  if (stream.killed || !pid) throw new Error('No marks: check the simulator, pairing, and tdsrv')
} finally {
  clearTimeout(timeout)
  stream.kill()
}

// Bun preload for the app's test of a position whose contract can't be looked up: the futures
// and their option are unknown to the simulator for as long as the file LOOKUPS_FAIL is there.
import { existsSync } from 'node:fs'
import { ApiError } from '@tasty-desk/core'
import { MockMarket } from '../src/sim/market'
import { MockTransport } from '../src/sim/transport'
import './mixedPositions'

const request = MockTransport.prototype.request
MockTransport.prototype.request = async function (method, path, opts): Promise<any> {
  if (/^\/instruments\/future/.test(path) && existsSync(process.env.LOOKUPS_FAIL!)) throw new ApiError('Service unavailable', 503)
  return request.call(this, method, path, opts)
}
// The simulator's prices go by either name of a future, the real ones by the quote symbol only.
const known = MockMarket.prototype.underlyingByStreamer
MockMarket.prototype.underlyingByStreamer = function (name) {
  return name.startsWith('/') && !name.includes(':') ? undefined : known.call(this, name)
}

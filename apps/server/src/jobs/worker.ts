// Job worker: runs pure computations off the server's event loop.
// Protocol: main posts { kind, input }; the worker posts
//   { type: 'progress', progress, message } ... then { type: 'result', result } or { type: 'error', error }.
import { computeVolatility, type VolatilityInput } from './volatility'

declare const self: Worker

const COMPUTE: Record<string, (input: any, progress: (p: number, msg: string) => void) => unknown> = {
  volatility: (input: VolatilityInput, progress) => computeVolatility(input, progress)
}

self.onmessage = (ev: MessageEvent<{ kind: string; input: unknown }>) => {
  const { kind, input } = ev.data
  const fn = COMPUTE[kind]
  try {
    if (!fn) throw new Error(`unknown job kind ${kind}`)
    const result = fn(input, (progress, message) => self.postMessage({ type: 'progress', progress, message }))
    self.postMessage({ type: 'result', result })
  } catch (e) {
    self.postMessage({ type: 'error', error: (e as Error).message })
  }
}

import { expect, open, test } from 'one/test'

// Dense-table renderers under streaming (docs/PERFORMANCE.md). Opt-in, because
// the streaming screen never settles and would block the cases after it:
//   TD_BENCH=1 one test bench/grid.one.test.ts --target ios ...  (not in tests/, so the default run skips it)
// scripts/bench-grid.sh measures the same screen with CPU sampling.
// The canvas run is short: open() waits 5 s at most for the page to settle, which it does once its feed has ended.
for (const [mode, seconds] of process.env.TD_BENCH ? ([['text', 10], ['canvas', 3]] as const) : []) {
  test(
    `bench: ${mode} grid, 3 dense watchlists, ~900 updates/s`,
    async () => {
      const app = await open(`/bench?mode=${mode}&seconds=${seconds}`)
      const out = app.getByTestId('bench-result')
      let text = 'running'
      for (let i = 0; i < 40 && text === 'running'; i++) {
        await app.clock.advance(500)
        text = await out.text()
      }
      console.log(`BENCH ${mode} ${text}`)
      expect(text.startsWith('{')).toBe(true)
    },
    { targets: ['ios'] }
  )
}

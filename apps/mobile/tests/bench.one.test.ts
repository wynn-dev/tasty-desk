import { expect, open, test } from 'one/test'

// Dense-table renderers under streaming (docs/PERFORMANCE.md). Run with --fps on
// the iOS Simulator to also record CPU: one test --target ios --fps -g bench
for (const mode of ['text', 'canvas'] as const) {
  test(
    `bench: ${mode} grid, 3 dense watchlists, ~900 updates/s`,
    async () => {
      const app = await open(`/bench?mode=${mode}&seconds=10`)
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

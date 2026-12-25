/** The sound of orders and alerts: two soft bars of a marimba, a fourth up. Ours, and made here, so it needs no file. */
export function playNewsSound() {
  const ctx = new AudioContext()
  const out = ctx.createGain()
  out.gain.value = 0.16
  out.connect(ctx.destination)
  // a first moment for the sound card to wake in
  const start = ctx.currentTime + 0.05
  const note = (at: number, hz: number, level: number, length: number) => {
    const tone = ctx.createOscillator()
    const env = ctx.createGain()
    tone.frequency.value = hz
    env.gain.setValueAtTime(0, at)
    env.gain.linearRampToValueAtTime(level, at + 0.006)
    env.gain.exponentialRampToValueAtTime(0.0001, at + length)
    tone.connect(env).connect(out)
    tone.start(at)
    tone.stop(at + length)
    return tone
  }
  let last: OscillatorNode | undefined
  for (const [after, hz] of [[0, 523.25], [0.13, 698.46]]) {
    note(start + after, hz * 4, 0.12, 0.12) // the strike
    last = note(start + after, hz, 1, 0.7)
  }
  last!.onended = () => void ctx.close()
}

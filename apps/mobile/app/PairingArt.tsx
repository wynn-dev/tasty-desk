// A sample of candles on the welcome screen. No quote, account or server needed.
const closes = [44, 37, 39, 31, 26, 15, 23, 18, 22, 16, 29, 34, 41, 31, 30, 22, 25, 30, 18, 21, 33, 39, 53, 56, 49, 50, 45, 54, 60, 67, 63, 74, 73, 82, 77, 84, 79, 81, 69, 64, 71, 72, 61, 58, 60, 54, 42, 48, 41, 34, 31, 19, 21, 17, 8]

export function PairingArt() {
  return (
    <div aria-hidden="true" className="row" style={{ flex: '1 1 200px', maxHeight: 340, minHeight: 0, overflow: 'hidden', opacity: 0.6 }}>
      {closes.map((end, i) => {
        const start = closes[i - 1] ?? 39
        const color = end < start ? 'var(--up)' : 'var(--down)'
        const high = 2 + (i * 3) % 7
        const low = 2 + (i * 5) % 6
        return (
          <div key={i} style={{ position: 'relative', height: '100%', flex: 1 }}>
            <div style={{ position: 'absolute', top: `${Math.min(start, end) - high}%`, height: `${Math.abs(start - end) + high + low}%`, left: '50%', width: 1, backgroundColor: color }} />
            <div style={{ position: 'absolute', top: `${Math.min(start, end)}%`, height: `${Math.abs(start - end)}%`, left: '17%', width: '72%', backgroundColor: color }} />
          </div>
        )
      })}
    </div>
  )
}

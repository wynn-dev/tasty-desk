// Terminal input without echo, for secrets. Falls back to reading stdin
// lines when it is not a TTY (pipes, files).

let lineBuffer: string[] | null = null

async function stdinLines(): Promise<string[]> {
  if (!lineBuffer) lineBuffer = (await new Response(Bun.stdin.stream()).text()).split(/\r?\n/)
  return lineBuffer
}

export function isInteractive() {
  return !!process.stdin.isTTY && !!process.stdout.isTTY
}

/** Read one line. `hidden` turns echo off on a TTY. Never logs the value. */
export async function ask(question: string, opts: { hidden?: boolean; fallback?: string } = {}): Promise<string> {
  if (!process.stdin.isTTY) {
    const lines = await stdinLines()
    return (lines.shift() ?? opts.fallback ?? '').trim()
  }
  process.stdout.write(question)
  if (!opts.hidden) {
    for await (const line of console) return line.trim() || opts.fallback || ''
    return opts.fallback ?? ''
  }
  return new Promise<string>((resolve) => {
    const stdin = process.stdin
    let value = ''
    stdin.setRawMode(true)
    stdin.resume()
    const onData = (buf: Buffer) => {
      for (const ch of buf.toString('utf8')) {
        if (ch === '\r' || ch === '\n') {
          stdin.setRawMode(false)
          stdin.pause()
          stdin.off('data', onData)
          process.stdout.write('\n')
          resolve(value.trim())
          return
        }
        if (ch === '\u0003') {
          stdin.setRawMode(false)
          process.stdout.write('\n')
          process.exit(130)
        }
        if (ch === '\u007f' || ch === '\b') value = value.slice(0, -1)
        else value += ch
      }
    }
    stdin.on('data', onData)
  })
}

export async function confirm(question: string, def = false): Promise<boolean> {
  if (!isInteractive()) return def
  const a = (await ask(`${question} ${def ? '[Y/n]' : '[y/N]'} `)).toLowerCase()
  if (!a) return def
  return a === 'y' || a === 'yes'
}

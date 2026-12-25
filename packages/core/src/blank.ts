// The secrets this process holds for tastytrade, and the one function that
// takes them out of text. tastytrade and the quote feed word their own errors,
// and an error can repeat the request that caused it. So the HTTP transport
// takes them out of an error answer before it becomes an error (http.ts,
// `hide`): an order's error is saved and shown long after anything remembers
// the token. And whatever leaves the process as text (a log line, command
// output, a message to a device, an answer to an AI agent, the audit log) goes
// through `blankSecrets` on its way out, for text from anywhere else. Only
// the place of a secret changes: an error's type, status, code and the rest
// of its text stay as tastytrade gave them.

export type SecretKind = 'client secret' | 'refresh token' | 'access token' | 'quote token'

/** Shorter values are not tastytrade's (a test's stand-in): hiding them would eat ordinary words. */
const MIN_LENGTH = 16
/** A cut-off copy still counts from this many leading characters on. */
const PROBE = 12
/** The current value and the ones before it: an error about a request sent with the old one can come late. */
const KEPT = 4

const held = new Map<SecretKind, string[]>()
/** [what to look for, what to put there] */
let needles: [string, string][] = []
/** the first characters of each, which is what the text is searched for */
let probes: string[] = []

/** Remember a secret from the moment it is known, so text that repeats it is blanked. */
export function holdSecret(kind: SecretKind, value: unknown) {
  if (typeof value !== 'string' || value.length < MIN_LENGTH) return
  const values = held.get(kind) ?? []
  if (values[0] === value) return
  held.set(kind, [value, ...values.filter((v) => v !== value)].slice(0, KEPT))
  needles = []
  for (const [k, vs] of held)
    for (const v of vs) {
      // as it is, as it stands inside a JSON string, and as it stands in a URL or a form body
      for (const form of new Set([v, JSON.stringify(v).slice(1, -1), encodeURIComponent(v)])) needles.push([form, `[${k} hidden]`])
    }
  probes = [...new Set(needles.map(([n]) => n.slice(0, PROBE)))]
}

/** `text` without any secret held: each one, whole or cut off after its first characters, is replaced by a label. */
export function blankSecrets(text: string): string {
  const starts: number[] = []
  for (const probe of probes) for (let at = text.indexOf(probe); at >= 0; at = text.indexOf(probe, at + 1)) starts.push(at)
  if (!starts.length) return text
  starts.sort((a, b) => a - b)
  let out = ''
  let from = 0
  for (const at of starts) {
    if (at < from) continue
    // Two tokens can begin alike (the same header): take the one that covers most here.
    let length = 0
    let label = ''
    for (const [secret, l] of needles) {
      let n = 0
      while (n < secret.length && text[at + n] === secret[n]) n++
      if (n > length) [length, label] = [n, l]
    }
    out += text.slice(from, at) + label
    from = at + length
  }
  return out + text.slice(from)
}

/** The same for an answer of any shape: every text in it, the names of its fields included. */
export function blankSecretsIn<T>(value: T): T {
  if (typeof value === 'string') return blankSecrets(value) as T
  if (Array.isArray(value)) return value.map((v) => blankSecretsIn(v)) as T
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [blankSecrets(k), blankSecretsIn(v)])) as T
  return value
}

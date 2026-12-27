import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'

// One draws again for a state that is set to the value it already has, while
// another update of that component waits. In an effect that runs after every
// render that has no end: the app hung on a refused review.
it('sets a state after every render only when it changed', () => {
  const app = join(import.meta.dirname, '../app')
  const files = readdirSync(app, { recursive: true, encoding: 'utf8' }).filter((f) => /\.tsx?$/.test(f))
  const effects = files.flatMap((f) =>
    // from the start of an effect to its end, where that end has no list of what it depends on; what it sets itself, not in a callback
    [...readFileSync(join(app, f), 'utf8').matchAll(/^( *)use(?:Layout)?Effect\(\(\) => \{\n((?:(?!\n\1\}).)*\n)\1\}\)$/gms)].map((m) => ({ f, sets: m[2].split('\n').filter((l) => /^ {4}\S.*?\bset[A-Z]\w*\(|^ {4}set[A-Z]/.test(l)) }))
  )
  const measured = effects.filter((e) => e.sets.length)
  expect(measured.map((e) => e.f).sort()).toEqual(['Ticket.tsx', 'Ticket.tsx', 'size.ts'])
  for (const { f, sets } of measured) for (const line of sets) expect(line, f).toMatch(/^ *if \(.*(!==|Math\.abs).*\) set/)
})

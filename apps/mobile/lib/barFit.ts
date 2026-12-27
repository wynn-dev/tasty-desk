// What the bar says of the symbol, whole in the room it has: a contract's name
// is longer than the bar of a folded or half open Duo. The simulator's tag
// always stands, on the line that has room for it. Words shrink to FLOOR and no
// further; from there shorter ones are said.
import { ems, nameSize } from './gridFit'

export const BAR_TEXT = { name: 16, price: 13, tag: 11 }
/** Points nothing in the bar is written smaller than. */
export const FLOOR = 11
/** The tag's own padding, and between it and the words. */
const TAG = { pad: 8, gap: 6 }

export interface BarWords {
  name: string
  /** follows the name, where there is room for it */
  then?: string
  /** the second line at the widest it is expected to get, then shorter ways to say it */
  lines: string[]
  /** the same of the tag */
  tags?: string[]
}

export interface BarFit {
  /** the first line */
  title: string
  /** a contract's expiration, when it has to stand before the second line */
  date?: string
  /** which of `lines` */
  line: number
  tag?: string
  /** points each is written at */
  size: { title: number; line: number; tag: number }
  /** the tag stands by the name, else by the second line */
  up: boolean
  /** points across, both lines */
  width: number
}

const small = (s: { title: number; line: number }) => Math.min(s.title, s.line)

function fitOne(title: string, line: string, tag: string | undefined, tagSize: number, room: number, text: number) {
  const most = { title: BAR_TEXT.name * text, line: BAR_TEXT.price * text }
  const beside = tag ? Math.ceil(ems(tag) * tagSize) + TAG.pad + TAG.gap : 0
  const at = (up: boolean) => ({ title: nameSize(title, up ? room - beside : room, most.title), line: nameSize(line, up ? room : room - beside, Math.max(FLOOR, most.line)) })
  const least = (s: { title: number; line: number }) => (small(s) < FLOOR ? 0 : 1) + Math.min(s.title / most.title, s.line / most.line)
  const [above, below] = [at(true), at(false)]
  // where nothing gets too small, then where the words shrink least, then by the name
  const up = least(above) >= least(below)
  const size = { ...(up ? above : below), tag: tagSize }
  return { size, up, width: Math.ceil(Math.max(ems(title) * size.title + (up ? beside : 0), ems(line) * size.line + (up ? 0 : beside))) }
}

/** `text`: how much larger than usual the words are. */
export function barFit({ name, then, lines, tags, room, text }: BarWords & { room: number; text: number }): BarFit {
  const day = / (\d\d\/\d\d\/\d\d)(?= )/.exec(name)
  const heads: { title: string; date?: string }[] = [{ title: name }]
  if (then) heads.unshift({ title: `${name} ${then}` })
  if (day) heads.push({ title: name.replace(day[0], ''), date: day[1] })
  let best: BarFit | undefined
  for (const head of heads)
    for (const [line, words] of lines.entries())
      for (const tag of tags?.length ? tags : [undefined])
        for (const tagSize of [Math.max(FLOOR, BAR_TEXT.tag * text), FLOOR]) {
          const fit: BarFit = { ...head, line, tag, ...fitOne(head.title, [head.date, words].filter(Boolean).join(' '), tag, tagSize, room, text) }
          if (small(fit.size) >= FLOOR) return fit
          if (!best || small(fit.size) > small(best.size)) best = fit
        }
  return best!
}

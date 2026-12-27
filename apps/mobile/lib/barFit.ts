// What the bar says of the symbol, whole in the room it has: a contract's name
// is longer than the bar of a folded or half open Duo. The simulator's tag
// always stands, on the line that has room for it.
import { ems, nameSize } from './gridFit'

export const BAR_TEXT = { name: 16, price: 13, tag: 10 }
/** The tag's own padding, and between it and the words. */
const TAG = { pad: 8, gap: 6 }
/** A name no smaller than this can be read. */
const LEGIBLE = 10.5

export interface BarFit {
  /** the first line: the name, with what follows it if that leaves the name legible */
  title: string
  /** points each line is written at */
  name: number
  price: number
  /** the tag stands by the name, else by the price */
  up: boolean
  /** points across, both lines */
  width: number
}

/** `then`: follows the name where there is room. `price`: the widest the second line is expected to get. `text`: how much larger than usual the words are. */
export function barFit({ name, then, price, tag, room, text }: { name: string; then?: string; price: string; tag?: string; room: number; text: number }): BarFit {
  if (then) {
    const both = barFit({ name: `${name} ${then}`, price, tag, room, text })
    if (both.name >= LEGIBLE) return both
  }
  const beside = tag ? Math.ceil(ems(tag) * BAR_TEXT.tag * text) + TAG.pad + TAG.gap : 0
  const most = { name: BAR_TEXT.name * text, price: BAR_TEXT.price * text }
  const sizes = (up: boolean) => ({ name: nameSize(name, up ? room - beside : room, most.name), price: nameSize(price, up ? room : room - beside, most.price) })
  const least = (s: { name: number; price: number }) => Math.min(s.name / most.name, s.price / most.price)
  // where it shrinks the words least, by the name if it is the same
  const up = least(sizes(true)) >= least(sizes(false))
  const size = sizes(up)
  return { title: name, ...size, up, width: Math.ceil(Math.max(ems(name) * size.name + (up ? beside : 0), ems(price) * size.price + (up ? 0 : beside))) }
}

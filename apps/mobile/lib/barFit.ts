// What the bar says of the symbol, whole in the room it has: a contract's name
// is longer than the bar of a folded or half open Duo. The simulator's tag
// always stands, on the line that has room for it.
import { ems, nameSize } from './gridFit'

export const BAR_TEXT = { name: 16, price: 13, tag: 10 }
/** The tag's own padding, and between it and the words. */
const TAG = { pad: 8, gap: 6 }

export interface BarFit {
  /** points each line is written at */
  name: number
  price: number
  /** the tag stands by the name, else by the price */
  up: boolean
  /** points across, both lines */
  width: number
}

/** `price`: the widest it is expected to get. `text`: how much larger than usual the words are. */
export function barFit({ name, price, tag, room, text }: { name: string; price: string; tag?: string; room: number; text: number }): BarFit {
  const beside = tag ? Math.ceil(ems(tag) * BAR_TEXT.tag * text) + TAG.pad + TAG.gap : 0
  const most = { name: BAR_TEXT.name * text, price: BAR_TEXT.price * text }
  const up = ems(name) * most.name + beside <= room
  const size = { name: nameSize(name, up ? room - beside : room, most.name), price: nameSize(price, up ? room : room - beside, most.price) }
  return { ...size, up, width: Math.ceil(Math.max(ems(name) * size.name + (up ? beside : 0), ems(price) * size.price + (up ? 0 : beside))) }
}

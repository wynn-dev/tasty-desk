/**
 * The values of an order or a position that tastytrade sent in a form that
 * can't be read, by their name there. The mapped fields hold something to show
 * instead (0, nothing), which a decision to send must not take for the real
 * value. A symbol: it goes with every copy made here and never to a client
 * (JSON leaves it out).
 */
export const UNREAD: unique symbol = Symbol('unread')

/** What says whether an order still works, and how much of it filled. */
export const PROGRESS = ['status', 'legs', 'quantity', 'remaining-quantity', 'fills'] as const

/** Which of `fields` (every one without it) of an order or position could not be read. */
export const unreadOf = (x: { [UNREAD]?: readonly string[] }, fields?: readonly string[]): string[] => (x[UNREAD] ?? []).filter((f) => !fields || fields.includes(f))

/** A number the way tastytrade writes one, as a number or in digits. */
export const readNumber = (v: unknown): number | undefined => ((typeof v === 'number' || (typeof v === 'string' && v.trim() !== '')) && Number.isFinite(Number(v)) ? Number(v) : undefined)

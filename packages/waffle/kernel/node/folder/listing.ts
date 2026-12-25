/**
 * The names in a directory of the folder, in an order that lasts. A program reads them in pieces, and says each time after which place
 * it wants to go on. That can be another process than the one that has begun, or much later, and files come and go meanwhile. So a
 * place is no count but a hash of the name, as in ext4: whatever changes, a name that stays is told exactly once.
 */

/** The places of `.` and `..`, and the start. */
export const Place = { START: 0, SELF: 1, ABOVE: 2 } as const
const FIRST = Place.ABOVE + 1
/** The hash has 52 bits, so a place is a whole number in a double. */
const LOW_BITS = 20
const LOW_RANGE = 2 ** LOW_BITS
/** So many directories a thread reads at once without asking the computer again for the rest of one. */
const MOST = 4

export interface Listing {
  /** Which open file. */
  readonly ticket: number
  readonly names: readonly string[]
  /** The place of each name, in ascending order. */
  readonly places: readonly number[]
}
/** Two hashes of 32 bits in one loop, after `cyrb53` (public domain). */
function hashOf(name: string): number {
  let one = 0xdeadbeef
  let two = 0x41c6ce57
  for (let i = 0; i < name.length; i++) {
    const code = name.charCodeAt(i)
    one = Math.imul(one ^ code, 0x9e3779b1)
    two = Math.imul(two ^ code, 0x5f356495)
  }
  one = Math.imul(one ^ (one >>> 16), 0x85ebca6b) ^ Math.imul(two ^ (two >>> 13), 0xc2b2ae35)
  two = Math.imul(two ^ (two >>> 16), 0x85ebca6b) ^ Math.imul(one ^ (one >>> 13), 0xc2b2ae35)
  return (one >>> 0) * LOW_RANGE + ((two >>> 0) & (LOW_RANGE - 1))
}
function ordered(ticket: number, names: readonly string[]): Listing {
  const all = names.map((name) => ({ name, place: FIRST + hashOf(name) }))
  all.sort((a, b) => a.place - b.place || (a.name < b.name ? -1 : 1))
  let last = 0
  // Two names with one hash need two places.
  const places = all.map(({ place }) => (last = Math.max(place, last + 1)))
  return { ticket, names: all.map(({ name }) => name), places }
}
/** The index of the first name behind this place. */
export function firstAfter({ places }: Listing, place: number): number {
  let low = 0
  let high = places.length
  while (low < high) {
    const middle = (low + high) >>> 1
    if (places[middle]! > place) high = middle
    else low = middle + 1
  }
  return low
}

/** Those that this thread has read last. Any of them can be read again: it is then as if somebody had looked a little later. */
export class Listings {
  private all: Listing[] = []

  /** The names in an open directory. Whoever begins at the start wants to see what is there now. */
  of(ticket: number, place: number, read: () => readonly string[] | number): Listing | number {
    const known = this.all.find((each) => each.ticket === ticket)
    if (known && place > Place.ABOVE) return known
    this.all = this.all.filter((each) => each !== known)
    const names = read()
    if (typeof names === "number") return names
    const listing = ordered(ticket, names)
    this.all.push(listing)
    if (this.all.length > MOST) this.all.shift()
    return listing
  }
}

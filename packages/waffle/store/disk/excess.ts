import type { Unreadable } from "./disk-file.ts"
import type { Missing } from "./tree.ts"

/** How many nodes more one tree of a volume lacks than another one. */
export interface Excess {
  /** As it is now. */
  readonly now: number
  /** Once the device gives everything that only this tree can't read now, and nothing that only the other one can't. */
  readonly least: number
  /** The other way round. */
  readonly most: number
  /** Why it isn't known exactly. */
  readonly unread: Unreadable | undefined
}

/** A node that both trees can't read now says nothing: it comes back for both, or for none. */
export function excessOf(one: Missing, other: Missing): Excess {
  const [here, there] = [unreadOnlyIn(one, other), unreadOnlyIn(other, one)]
  const now = one.count - other.count
  return {
    now,
    least: now - mostBack(one, here.length),
    most: now + mostBack(other, there.length),
    unread: here[0] ?? there[0],
  }
}
const unreadOnlyIn = ({ unread }: Missing, other: Missing): Unreadable[] =>
  Array.from(unread).flatMap(([block, why]) => (other.unread.has(block) ? [] : why))
/** So many nodes can come with these at most. Nobody knows how many are below them, only that each other one is missing too. */
const mostBack = ({ count, damaged, unread }: Missing, these: number): number =>
  these === 0 ? 0 : count - damaged.length - (unread.size - these)

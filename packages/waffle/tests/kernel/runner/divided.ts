/** Divides the cases of a suite among its parts, so that all parts end at about the same time and a group stays in one page. */

/** A case is called `GROUP: WHAT`. */
const END_OF_GROUP = ": "
export const groupOf = (name: string): string => name.split(END_OF_GROUP, 1)[0]!

/**
 * The part of each group, from 0. The longest group goes first, and each to the part that has the least to do. A group that
 * `seconds` doesn't know counts as an average one, so a new group runs without a line there.
 */
export function divided(
  groups: Iterable<string>,
  seconds: Readonly<Record<string, number>>,
  parts: number,
): ReadonlyMap<string, number> {
  const known = Object.values(seconds)
  const average = known.reduce((sum, one) => sum + one, 0) / known.length
  const timeOf = (group: string): number => seconds[group] ?? average
  const all = Array.from(new Set(groups)).toSorted(
    (one, other) => timeOf(other) - timeOf(one) || (one < other ? -1 : 1),
  )
  const busy = Array.from({ length: parts }, () => 0)
  const partOf = new Map<string, number>()
  for (const group of all) {
    const part = busy.indexOf(Math.min(...busy))
    busy[part]! += timeOf(group)
    partOf.set(group, part)
  }
  return partOf
}

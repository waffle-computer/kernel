/** How the memory of a program grows, for all Workers that run one. */
import type { OutsideMemory } from "./first-memory.ts"

/** Makes the memory so many pages larger, or answers false when there is no room. */
export type AddPages = (pages: number) => boolean

/**
 * Make a memory that `has` so many pages at least `missing` pages larger, for its program. It gets half as much again as it has
 * grown since it began, because WebKit copies every memory after the eighth at each step. A program that grows by one step at
 * a time would otherwise wait for the square of its size. The last step goes to the maximum: without that, a program that comes
 * near it would grow by single pages from there on.
 */
export function growAhead(
  { initial, maximum = Infinity }: OutsideMemory,
  has: number,
  missing: number,
  add: AddPages,
): boolean {
  const ahead = (has + missing - initial) >> 1
  const most = Math.max(missing, Math.min(missing + ahead, maximum - has))
  return add(most) || (most > missing && add(missing))
}

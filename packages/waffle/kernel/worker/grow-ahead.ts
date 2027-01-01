/** How the memory of a program without threads grows, for all Workers that run one. */
import { type OutsideMemory, PAGE_LIMIT } from "./first-memory.ts"

/** Makes the memory so many pages larger, or answers false when there is no room. */
export type AddPages = (pages: number) => boolean

/**
 * Make a memory that `has` so many pages at least `missing` pages larger, for its program. It gets half as much again as it has
 * grown since it began, because WebKit copies every memory after the eighth at each step. A program that grows by one step at
 * a time would otherwise wait for the square of its size.
 *
 * Near a limit it gets less ahead, or it would grow by single pages from there on. Its maximum is known, so the last step goes
 * there. When the page or the engine has no room for so much, half of it is tried, and half of that.
 */
export function growAhead(
  { initial, maximum = PAGE_LIMIT }: OutsideMemory,
  has: number,
  missing: number,
  add: AddPages,
): boolean {
  const wanted = has + missing
  let ahead = Math.min((wanted - initial) >> 1, maximum - wanted)
  for (; ahead > 0; ahead >>= 1) if (add(missing + ahead)) return true
  return add(missing)
}

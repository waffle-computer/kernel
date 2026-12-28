/** Shared memories for tests that make no real ones. */
import { type Kernel, type MemoryLimits, type MemoryNeeds, type MemoryRoom, NONE } from "./core.ts"

/** More than any test needs. */
export const ALL_ROOM: MemoryRoom = { shared: 2 ** 30, all: 2 ** 30 }
export const GROWTH_LIMITS: MemoryLimits = {
  pages: ALL_ROOM.all,
  shared: ALL_ROOM.shared,
  small: 0,
  spare: 0,
}
export const needs = (more: Partial<MemoryNeeds> = {}): MemoryNeeds => ({
  useful: 0,
  preferred: 0,
  pages: 1,
  most: 1,
  spare: 0,
  tables: 0,
  ...more,
})
/** The process of `slot` runs in a new memory from now on, in which it may have `most` pages. Whether there was one. */
export function beginInMemory(
  kernel: Pick<Kernel, "keepMemory" | "madeMemory" | "useMemory">,
  slot: number,
  most: number,
  pages = 1,
): boolean {
  if (!kernel.keepMemory(slot, needs({ pages, most }), ALL_ROOM)) return false
  kernel.madeMemory(slot, pages)
  kernel.useMemory(slot)
  return true
}
/** The same, and answers its number, or `NONE`. */
export const giveMemory = (kernel: Kernel, slot: number, most: number, pages = 1): number =>
  beginInMemory(kernel, slot, most, pages) ? kernel.memoryOf(slot) : NONE

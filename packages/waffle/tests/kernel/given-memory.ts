/** Shared memories for tests that make no real ones. */
import {
  type Kernel,
  type MemoryLimits,
  type MemoryNeeds,
  type MemoryRoom,
  NONE,
} from "./core.ts"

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
  const kept = kernel.keepMemory(slot, needs({ pages, most }), ALL_ROOM)
  if (typeof kept !== "boolean") throw new Error("the host did not answer the memory request")
  if (!kept) return false
  kernel.madeMemory(slot, pages)
  kernel.useMemory(slot)
  return true
}
/** The same, and answers its number, or `NONE`. */
export const tryGiveMemory = (kernel: Kernel, slot: number, most: number, pages = 1): number =>
  beginInMemory(memoryCalls(kernel), slot, most, pages) ? kernel.memoryOf(slot) : NONE

/** Setup needs a real memory. Only a case that tries a refusal can use NONE. */
export function giveMemory(kernel: Kernel, slot: number, most: number, pages = 1): number {
  const memory = tryGiveMemory(kernel, slot, most, pages)
  if (memory < 0) throw new Error("the process did not receive a memory")
  return memory
}

type MemoryCalls = Pick<
  Kernel,
  | "keepMemory"
  | "madeMemory"
  | "useMemory"
  | "releaseMemory"
  | "giveUpMemory"
  | "passKept"
  | "reserveMemory"
  | "setMemoryPages"
>

/** Use the same host that serves the program, including while a test interrupts a change. */
export function memoryCalls(kernel: Kernel): MemoryCalls {
  return kernel.core ?? kernel
}

/** Both counters are updated without the lock. An unanswered call is not a count. */
export function countPages(kernel: Kernel, pages: number): number {
  const count = (kernel.core ?? kernel).countMemory(pages)
  if (count === undefined) throw new Error("the host did not count the pages")
  return count
}

export function countMemories(kernel: Kernel, change: number): number {
  const count = (kernel.core ?? kernel).countMemories(change)
  if (count === undefined) throw new Error("the host did not count the memories")
  return count
}

/** Shared memories for tests that make no real ones. */
import {
  G,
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
  if (!kernel.keepMemory(slot, needs({ pages, most }), ALL_ROOM)) return false
  kernel.madeMemory(slot, pages)
  kernel.useMemory(slot)
  return true
}
/** The same, and answers its number, or `NONE`. */
export const giveMemory = (kernel: Kernel, slot: number, most: number, pages = 1): number =>
  beginInMemory(memoryCalls(kernel), slot, most, pages) ? kernel.memoryOf(slot) : NONE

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

/** The host checks both slots before asking Rust to move the reservation. */
export function passKept(kernel: Kernel, from: number, to: number): void {
  if (kernel.keptFor(from) === NONE || kernel.keptFor(to) !== NONE) return
  memoryCalls(kernel).passKept(from, to)
}

export function giveUpKept(kernel: Kernel, slot: number): void {
  if (kernel.keptFor(slot) !== NONE) memoryCalls(kernel).giveUpMemory(slot)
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

/** The page stores one more than its limit in a signed word. Zero means no limit. */
const MOST_PAGES = 0x7fff_fffe
export function setMemoryLimit(kernel: Pick<Kernel, "words">, pages: number): void {
  const limited = Math.max(0, Math.min(pages, MOST_PAGES))
  Atomics.store(kernel.words, G.MemoryLimit, limited + 1)
}

/**
 * The tables of features that are still to come. Each has its room here, so that a feature adds only what its rows hold. The
 * first word of a row is 0 when the row is free, and each row or pair of rows has a cache line of its own.
 */
import { PROCESS_FILES_OPEN } from "../core-ts/terminals/kernel/rows.ts"
import { MODULE_BASE, MODULE_WORDS } from "../core-ts/combined/kernel/layout.ts"

/** Named semaphores. A list of who waits takes 33 of the words. */
export const MAX_SEMAPHORES = 256
export const SEMAPHORE_WORDS = 48
/** Files that programs share as memory. Each `memfd_create` needs one, also when nobody has mapped it. */
export const MAX_MEMORY_OBJECTS = 1024
export const MEMORY_OBJECT_WORDS = 16
/** Who has mapped which part of them. */
export const MAX_MEMORY_MAPS = 1024
export const MEMORY_MAP_WORDS = 16
/** Signals with a value, which wait for their process. */
export const MAX_QUEUED_SIGNALS = 512
export const QUEUED_SIGNAL_WORDS = 8
/** Timers of `timer_create`. */
export const MAX_PROCESS_TIMERS = 128
export const PROCESS_TIMER_WORDS = 16
/** Which process listens at a port that the page can show. */
export const MAX_PORTS = 256
export const PORT_WORDS = 8

export const SEMAPHORE_BASE = (PROCESS_FILES_OPEN + 16) & ~15
export const MEMORY_OBJECT_BASE = SEMAPHORE_BASE + MAX_SEMAPHORES * SEMAPHORE_WORDS
export const MEMORY_MAP_BASE = MEMORY_OBJECT_BASE + MAX_MEMORY_OBJECTS * MEMORY_OBJECT_WORDS
export const QUEUED_SIGNAL_BASE = MEMORY_MAP_BASE + MAX_MEMORY_MAPS * MEMORY_MAP_WORDS
export const PROCESS_TIMER_BASE = QUEUED_SIGNAL_BASE + MAX_QUEUED_SIGNALS * QUEUED_SIGNAL_WORDS
export const PORT_BASE = PROCESS_TIMER_BASE + MAX_PROCESS_TIMERS * PROCESS_TIMER_WORDS
/** From here on nothing is given out. */
export const UNUSED_BASE = PORT_BASE + MAX_PORTS * PORT_WORDS
if (UNUSED_BASE > MODULE_BASE + MODULE_WORDS)
  throw new RangeError("the tables of features are too small")

/** The first word distinguishes files from the parts that programs map. */
export enum MemoryObjectKind {
  Free = 0,
  File = 1,
  Part = 2,
}
export enum MemoryObject {
  Kind = 0,
  File = 1,
  Seals = 2,
  Name = 3,
  Parts = 4,
  Writers = 5,
  Waiters = 6,
  Turns = 7,
  WORDS = MEMORY_OBJECT_WORDS,
}
/** A part uses the same row. Known has three words, Brings and Saved two each. */
export enum MemoryPart {
  Kind = MemoryObject.Kind,
  OfFile = 1,
  From = 2,
  Pieces = 3,
  NextOfFile = 4,
  Maps = 5,
  State = 6,
  Known = 7,
  Filled = 10,
  Busy = 11,
  Brings = 12,
  Saved = 14,
  WORDS = MEMORY_OBJECT_WORDS,
}
export enum MemoryMap {
  Part = 0,
  Memory = 1,
  Address = 2,
  Twin = 3,
  NextOfPart = 4,
  NextOfMemory = 5,
  Count = 6,
  Flags = 7,
  Seen = 8,
  Brought = 10,
  WORDS = MEMORY_MAP_WORDS,
}

/** Linux leaves six bytes of the name for the memfd prefix. */
export const MEMFD_NAME_MAX = 249
export const Memfd = {
  CLOEXEC: 1,
  ALLOW_SEALING: 2,
  HUGETLB: 4,
  NOEXEC_SEAL: 8,
  EXEC: 16,
} as const

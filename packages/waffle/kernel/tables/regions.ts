/**
 * The tables of features that are still to come. Each has its room here, so that a feature adds only what its rows hold. The
 * first word of a row is 0 when the row is free, and each row or pair of rows has a cache line of its own.
 */
import { PassedFile, PROCESS_FILES_OPEN } from "./rows.ts"
import { G, MODULE_BASE, MODULE_WORDS } from "./layout.ts"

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
/** Open files in messages. When 1024 are on their way, one more message may still bring as many as one has. */
export const MAX_PASSED_FILES = 1280

export const SEMAPHORE_BASE = (PROCESS_FILES_OPEN + 16) & ~15
export const MEMORY_OBJECT_BASE = SEMAPHORE_BASE + MAX_SEMAPHORES * SEMAPHORE_WORDS
export const MEMORY_MAP_BASE = MEMORY_OBJECT_BASE + MAX_MEMORY_OBJECTS * MEMORY_OBJECT_WORDS
export const QUEUED_SIGNAL_BASE = MEMORY_MAP_BASE + MAX_MEMORY_MAPS * MEMORY_MAP_WORDS
export const PROCESS_TIMER_BASE = QUEUED_SIGNAL_BASE + MAX_QUEUED_SIGNALS * QUEUED_SIGNAL_WORDS
export const PORT_BASE = PROCESS_TIMER_BASE + MAX_PROCESS_TIMERS * PROCESS_TIMER_WORDS
export const PASSED_FILE_BASE = PORT_BASE + MAX_PORTS * PORT_WORDS
/** Every Worker can raise the last reported monotonic time. Keep its double on a cache line of its own. */
export const TOLD_BASE = PASSED_FILE_BASE + MAX_PASSED_FILES * PassedFile.WORDS
export const TOLD_WORDS = 16
/** From here on nothing is given out. */
export const UNUSED_BASE = TOLD_BASE + TOLD_WORDS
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
/** The kernel raises this before publishing a part. Take a fresh bound for each scan, even after an empty one. */
export const partHigh = (words: Int32Array): number =>
  Math.min(Atomics.load(words, G.PartHigh), MAX_MEMORY_OBJECTS)

/** The numbers of files and parts begin with this one. */
const FIRST_PART = 1
export const partAt = (part: number): number =>
  MEMORY_OBJECT_BASE + (part - FIRST_PART) * MemoryPart.WORDS
/** Who has the part's buffer for itself. */
export const busyAt = (part: number): number => partAt(part) + MemoryPart.Busy
/** `MemoryPart.State` */
export enum PartState {
  None,
  Asked,
  Ready,
  Full,
  Leaving,
  Refused,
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

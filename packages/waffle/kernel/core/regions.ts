/**
 * The tables of features that are still to come. Each has its room here, so that a feature adds only what its rows hold. The
 * first word of a row is 0 when the row is free, and each row or pair of rows has a cache line of its own.
 */
import { PROCESS_FILES_OPEN } from "../tables/rows.ts"
import { MODULE_BASE, MODULE_WORDS } from "../tables/layout.ts"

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
/**
 * The latest moment that the shared clock has told anybody, a double. Every look at that clock raises it, so it has its cache line for
 * itself.
 */
export const TOLD_BASE = PORT_BASE + MAX_PORTS * PORT_WORDS
export const TOLD_WORDS = 16
/** From here on nothing is given out. */
export const UNUSED_BASE = TOLD_BASE + TOLD_WORDS
if (UNUSED_BASE > MODULE_BASE + MODULE_WORDS)
  throw new RangeError("the tables of features are too small")

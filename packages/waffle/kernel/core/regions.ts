/**
 * The tables of features that are still to come. Each has its room here, so that a feature adds only what its rows hold. The
 * first word of a row is 0 when the row is free, and each row or pair of rows has a cache line of its own.
 */
import { NETWORK_BASE, Network } from "../core-ts/terminals/kernel/rows.ts"
import { MODULE_BASE, MODULE_WORDS } from "../core-ts/combined/kernel/layout.ts"

/** Commands and apps that the page has started. */
export const MAX_APPS = 256
export const APP_WORDS = 16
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

export const APP_BASE = (NETWORK_BASE + Network.WORDS + 15) & ~15
export const SEMAPHORE_BASE = APP_BASE + MAX_APPS * APP_WORDS
export const MEMORY_OBJECT_BASE = SEMAPHORE_BASE + MAX_SEMAPHORES * SEMAPHORE_WORDS
export const MEMORY_MAP_BASE = MEMORY_OBJECT_BASE + MAX_MEMORY_OBJECTS * MEMORY_OBJECT_WORDS
export const QUEUED_SIGNAL_BASE = MEMORY_MAP_BASE + MAX_MEMORY_MAPS * MEMORY_MAP_WORDS
export const PROCESS_TIMER_BASE = QUEUED_SIGNAL_BASE + MAX_QUEUED_SIGNALS * QUEUED_SIGNAL_WORDS
export const PORT_BASE = PROCESS_TIMER_BASE + MAX_PROCESS_TIMERS * PROCESS_TIMER_WORDS
/** From here on nothing is given out. */
export const UNUSED_BASE = PORT_BASE + MAX_PORTS * PORT_WORDS
if (UNUSED_BASE > MODULE_BASE + MODULE_WORDS)
  throw new RangeError("the tables of features are too small")

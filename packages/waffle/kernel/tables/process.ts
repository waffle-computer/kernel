import { type Job, MOST_PIPES, MOST_PROCS, MAX_WORKERS, type MemoryState } from "./layout.ts"
/** Block tags: 0 is free, then one per process, one per pipe, one per Worker that may still write. */
export const PIPE_TAG = MOST_PROCS + 1

export const QUARANTINE_TAG = PIPE_TAG + MOST_PIPES

/** For blocks of modules beside the kernel, which check them themselves. */
export const MODULE_TAG = QUARANTINE_TAG + MAX_WORKERS

export enum MaskChange {
  Block = 0,
  Unblock = 1,
  Set = 2,
}

export enum Disposition {
  Default = 0,
  Ignore = 1,
  Handle = 2,
}

/** What `wait` tells about them. */
export enum WaitEvent {
  Ended = 1,
  Stopped = 2,
  Continued = 4,
}

/** Which children `wait` looks at. */
export enum WaitFor {
  Any = 0,
  Pid = 1,
  Group = 2,
}

/** `poll` bits. */
export enum Ready {
  In = 1,
  Out = 4,
  Err = 8,
  Hup = 16,
  Invalid = 32,
  /** The other side sends no more. Only those who ask with `WANT_END` are told. */
  End = 0x2000,
}

/** What a wait for a word of a program's memory answers, with the numbers that Wasm has for it. */
export enum WaitResult {
  Woken = 0,
  Changed = 1,
  Late = 2,
}

export class Condemned extends Error {}

/** What a program with threads needs to run in a memory of its own, in pages of 64 KiB. */
export interface MemoryNeeds {
  /** Memories that will do when nobody has them, and those that are best, a bit each. */
  readonly useful: number
  readonly preferred: number
  /** What it has there at first, and what it may have when the memory is new. */
  readonly pages: number
  readonly most: number
  /** So many more the engine may add to each, see `reservedFor`. */
  readonly spare: number
  readonly tables: number
}

/** In pages of 64 KiB. */
export interface MemoryLimits {
  readonly pages: number
  /** What only small programs get, so that a shell and its commands still work when a large one has taken the rest. */
  readonly spare: number
  /** The most that a small program has. */
  readonly small: number
  /**
   * For all memories that threads share, together. An engine may never give one back, so the kernel keeps them for later
   * programs, and what one program made it grow to is gone for programs with a memory of their own.
   */
  readonly shared: number
}

/** So many pages all shared memories may have together, and so many all programs. */
export interface MemoryRoom {
  readonly shared: number
  readonly all: number
}

export interface MemoryRow {
  readonly state: MemoryState
  /** What a program may have in it, what it has itself, and that with what is kept for whoever gets it. */
  readonly most: number
  readonly size: number
  readonly counts: number
}

export interface JobRequest {
  readonly kind: Job
  readonly module: number
  readonly block: number
  readonly value: number
  readonly bytes: number
  readonly arena: number
  readonly from: number
}

/** A bell and the Worker that sleeps on it. */
/** What the child of a `posix_spawn` doesn't have from its parent. */
export interface ChildStart {
  readonly beginsSession: boolean
  /** 0 for one of its own. */
  readonly group: number | undefined
  /** The signals that it holds back, a bit each. */
  readonly mask: number | undefined
  /** Those that it neither handles nor ignores. */
  readonly defaults: number
}

export interface BellOf {
  readonly worker: number
  readonly words: Int32Array
}

/** The descriptors of a new pipe in one word: the one to read from, and above it the one to write to. */
export const PipeEnds = { READS: 0xffff, WRITES_SHIFT: 16 } as const

/** How `wait` looks for a child. From `EVENTS_SHIFT` on are the bits of `WaitEvent` that it is about. */
export const WaitHow = {
  /** It does not wait when there is nothing to tell. */
  RETURNS: 1,
  /** The child stays as it is, to be told of again. */
  KEEPS: 2,
  EVENTS_SHIFT: 8,
} as const

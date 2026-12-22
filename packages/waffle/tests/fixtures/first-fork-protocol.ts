import type { RuntimeFileFailure } from "../../core/control/runtime-file-error.js"

export const FORKED_CHILD_STATUS = 77

/** The server answers this once the current case's stalled answer is under way. */
export const STALLED = "/stalled"

/** How the forks that wait for a stalled download stop waiting. */
export const StallEnd = {
  /** The download limit passes. */
  LIMIT: "limit",
  /** Their programs are killed. */
  KILL: "kill",
} as const
export type StallEnd = (typeof StallEnd)[keyof typeof StallEnd]

/** What the programs of one page do. */
export interface ForkPlan {
  /** Each batch starts once the one before it ended, and all its programs start at once. */
  readonly batches: readonly (readonly number[])[]
  /** Listen with `onError`. */
  readonly observe: boolean
  /** The first download stalls, and ends this way once all of the first batch wait for it. */
  readonly stall?: StallEnd
}

/** What one page heard about a file that failed to load. */
export interface FileFailure {
  readonly url: string
  readonly reason: RuntimeFileFailure
  readonly status: number | undefined
  readonly hasCause: boolean
}

/**
 * One page's exit codes, in the order its programs were started, and what `onError` heard. A
 * killed program's code is the signal.
 */
export interface FirstForkReport {
  readonly codes: readonly (number | null)[]
  readonly failures: readonly FileFailure[]
}

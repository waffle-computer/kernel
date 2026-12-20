// What the sweep's guests, its runner and a browser page share. It loads no WAT compiler.

export const PARENT = "/bin/parent"
export const CHILD = "/bin/child"
export const LEAF = "/bin/leaf"

/** The call the stack ends in. */
export const SweepCall = {
  PIPE_WRITE: "pipe write",
  SHARED_PIPE_WRITE: "pipe write beside another writer",
  PIPE_READ: "pipe read",
  FILE: "file open, write and close",
  SPAWN: "spawn and wait",
  FUTEX: "futex wait",
  SIGNAL: "signal dispatch",
} as const
export type SweepCall = (typeof SweepCall)[keyof typeof SweepCall]

/** Set to 1 in every child, so a test can tell its memory from others. */
export const IS_CHILD = 64
/** 1 while the child is inside the swept call. */
export const INSIDE = 68
/** How many frames deep the child got. */
export const DEPTH = 72
/** Set to 1 when the child caught the overflow of its call. */
export const CAUGHT = 76

export interface SweepSources {
  readonly parent: Uint8Array<ArrayBuffer>
  readonly child: Uint8Array<ArrayBuffer>
  readonly leaf: Uint8Array<ArrayBuffer>
}

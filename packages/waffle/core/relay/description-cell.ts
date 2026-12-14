import { objectFreeze } from "../../proc/intrinsics/core.js"

/** A description publishes one word. The page and kernel both check its layout. */
export const CellKind = objectFreeze({
  OFFSET: "offset",
  PIPE_FLAGS: "pipe-flags",
  TTY_FLAGS: "tty-flags",
} as const)
export type CellKind = (typeof CellKind)[keyof typeof CellKind]

export interface DescriptionCell {
  readonly kind: CellKind
  readonly buffer: SharedArrayBuffer
}

export interface PipeFlags {
  readonly buffer: SharedArrayBuffer
  /** Consumed once, by the install immediately following a paired pipe notice. */
  posted: string | undefined
}

export interface CellPublisher {
  post(cell: DescriptionCell): string
  withdraw(id: string): void
}

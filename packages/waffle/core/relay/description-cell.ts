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
  /** Creator-minted stable pipe allocation id for `PIPE_FLAGS` cells (Part B accounting). */
  readonly allocationId?: string
}

export interface PipeFlags {
  readonly buffer: SharedArrayBuffer
  /** Creator-minted stable pipe allocation id propagated with `PIPE_FLAGS` posts. */
  readonly allocationId?: string
  /** Consumed once, by the install immediately following a paired pipe notice. */
  posted: string | undefined
  /** The filesystem kernel has the cell, and writes it when the description's flags change. */
  kernelWrites: boolean
}

export interface CellPublisher {
  post(cell: DescriptionCell): string
  withdraw(id: string): void
}

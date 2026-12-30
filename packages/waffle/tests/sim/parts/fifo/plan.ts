/** Each process can have one descriptor at a time. A new open starts a new visit. */
import { Access, Signal } from "../../../../kernel/tables/layout.ts"
import type { Checked } from "../../lock/changes.ts"
import { FIRST_OF_PART } from "../calls.ts"

export const PATH = "/fifo"
export const MODE = 0o600
export const SIGNAL = Signal.INT
export const BOTH = Access.Read | Access.Write
export const FIRST = 0
export const MOST = 3
/** A write fits in an empty ring even if every other write is still there. */
export const BYTES = 2
export const letterOf = (actor: number, visit: number): number => visit * MOST + actor + 1
export interface Visit {
  readonly access: number
  readonly nonblock: boolean
  /** Store a pair of bytes and/or read a pair after open. */
  readonly io: boolean
  /** Remove the name and make a FIFO before this open. */
  readonly replace?: boolean
  /** Leave the descriptor for exit. */
  readonly keep?: boolean
}
export interface FifoPlan extends Checked {
  readonly programs: readonly (readonly Visit[])[]
  /** The last process sends the first a signal instead of opening the FIFO. */
  readonly interrupt?: boolean
  /** This process can end at any access. */
  readonly ends?: number | undefined
}
export const slotOf = (actor: number): number => actor + 1
export const pageOf = ({ programs }: FifoPlan): number => programs.length
export const actorsOf = (plan: FifoPlan): number => pageOf(plan) + 1

export enum N {
  OPENS = 1,
  OPENED,
  HANDLES,
  SENT,
  WRITES,
  WROTE,
  READS,
  READ,
  CLOSES,
  CLOSED,
  ENDS,
  GONE,
  BURIED,
  /** Only unmatched opens may remain. The page ends them now. */
  FINISH,
}
export enum Saw {
  /** The name leads to inode a, or nowhere. */
  NAME = FIRST_OF_PART,
  /** Process a holds a file on inode b, using pipe d. */
  HELD = FIRST_OF_PART + 1,
  FREE = FIRST_OF_PART + 2,
  /** The name kept by the file and the FIFO behind it disagree. */
  WRONG = FIRST_OF_PART + 3,
  /** Pipe a has received b bytes or given them up. */
  PUT = FIRST_OF_PART + 4,
  TOOK = FIRST_OF_PART + 5,
}

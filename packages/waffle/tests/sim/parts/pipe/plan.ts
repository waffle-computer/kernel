/** One pipe between processes in Workers of their own. They write, read, wait and end. */
import type { Checked } from "../../lock/changes.ts"
import { NOBODY } from "../../lock/owners.ts"
import { FIRST_OF_PART } from "../calls.ts"
import { LETTERS } from "../runs.ts"

export interface PipePlan extends Checked {
  /** What each writer writes, call by call, in bytes. */
  readonly writes: readonly (readonly number[])[]
  /** How much each reader takes at most in one call. */
  readonly reads: readonly number[]
  /** After so many calls each reader closes its end, whether something is left or not. Otherwise it reads until the end. */
  readonly leavesAfter?: number | undefined
  /** Blocks that nobody has at first. A pipe without one goes on with its small ring. */
  readonly free: number
  /** One more process takes as many blocks as were free so many times, and gives them back. An empty pipe has to let go of its own for that. */
  readonly borrows: number
  /** This writer or reader ends somewhere, and the page undoes what it left half done and ends its process. */
  readonly ends?: number | undefined
  /** The last reader is the page, which may not sleep. With the core in Rust it copies long pieces by itself, without the lock. */
  readonly pageReads?: boolean | undefined
  /**
   * Whoever writes, or reads, never waits at the pipe. It hears that nothing goes now, and comes again after a while. Everybody
   * who has that end shares this, because it belongs to the open file.
   */
  readonly writersTry?: boolean | undefined
  readonly readersTry?: boolean | undefined
}
/** The core in Rust moves so much with one step. */
export const ONE_STEP = 8192
/** Writers come first, then readers, then the one that borrows. */
export const readerOf = ({ writes }: PipePlan, reader: number): number => writes.length + reader
export const borrowerOf = (plan: PipePlan): number => readerOf(plan, plan.reads.length)
export const processesOf = ({ writes, reads, borrows }: PipePlan): number =>
  writes.length + reads.length + Number(borrows > 0)
/** Who ends the process of the one that has ended. It comes last. */
export const undertakerOf = (plan: PipePlan): number =>
  plan.ends === undefined ? NOBODY : processesOf(plan)
/** Whether an actor hears at once that it can't write or read now. */
export const isTrying = (plan: PipePlan, actor: number): boolean =>
  (actor < readerOf(plan, 0) ? plan.writersTry : plan.readersTry) ?? false
export const pageOf = (plan: PipePlan): number =>
  plan.pageReads ? borrowerOf(plan) - 1 : undertakerOf(plan)
/** With several readers, the first one has begun no program. So nobody shows it bytes, and its long reads take several steps. */
export const hasBegun = (plan: PipePlan, actor: number): boolean =>
  plan.reads.length === 1 || actor !== readerOf(plan, 0)
export const actorsOf = (plan: PipePlan): number =>
  processesOf(plan) + Number(plan.ends !== undefined)

/** The first row belongs to the shell that has started the others. */
export const slotOf = (actor: number): number => actor + 1

export enum N {
  /** A writer is about to put in the last `a` bytes of a write of `b`, and the kernel has answered that it took `a`. */
  WRITES = 1,
  WROTE = 2,
  /** `read` has answered `a`. After it come the `RUN`s that make up what it got. */
  GOT = 3,
  /** Letters that count on, from writer `a`, beginning with the letter `b`, and `d` of them. */
  RUN = 4,
  /** This process is about to let go of the end that takes bytes. */
  CLOSES = 5,
  /** Whoever borrows asks for its blocks. It gets them, and `a` of the bytes there change while they are its own, or it does not. */
  ASKS = 6,
  BORROWED = 7,
  REFUSED = 8,
  /** This process is about to close the end that gives bytes, and has done so. */
  LEAVES = 9,
  LEFT = 10,
  /** The page begins to end the process of the one that has ended, and is through with that. */
  BURIES = 11,
  BURIED = 12,
  /** The call that gives back blocks on loan has returned: those of the borrower, or the one of a long write in vain. */
  RELEASED = 13,
}
/** What the simulator saw of the pipe's row. Each was `a` and is `b`. */
export enum Saw {
  HEAD = FIRST_OF_PART,
  TAIL = FIRST_OF_PART + 1,
  BLOCK = FIRST_OF_PART + 2,
  STATE = FIRST_OF_PART + 3,
  /** How many bytes it says that it has room for. */
  BYTES = FIRST_OF_PART + 4,
  /** How many open files for writing there are. All processes here share one. */
  WRITERS = FIRST_OF_PART + 5,
  /** Which Worker has a block on loan for a long write, or `NOBODY`. Only the core in Rust lends them. */
  LOAN = FIRST_OF_PART + 6,
  /** How much room the pipe is asked to tell writers about. */
  NEED = FIRST_OF_PART + 7,
}

export const letterOf = (writer: number, count: number): number =>
  writer * LETTERS + (count % LETTERS)

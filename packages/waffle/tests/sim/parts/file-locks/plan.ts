/** Programs in Workers of their own that lock the same files, or bytes of them, wait for each other, and end with what they have. */
import type { Checked } from "../../lock/changes.ts"
import type { LockKind, LockMode } from "../../../../kernel/tables/file-locks.ts"
import { FIRST_OF_PART } from "../calls.ts"

/** The last byte that a request can name. One that ends there has no end. */
export const LAST_BYTE = 5
export const FILES = 2
/** One call. `flock` is about a whole file, so there `from` and `to` mean nothing. */
export interface Request {
  readonly file: number
  readonly mode: LockMode
  readonly from: number
  readonly to: number
  /** The program looks at nothing for so many steps after it, so that others find its locks. */
  readonly rests: number
  /**
   * It makes a second descriptor of the file and closes that. A process loses all its own locks on the file with it, so then the
   * request is to give up the whole file. Locks of an open file stay as they are.
   */
  readonly closes?: boolean
}
export interface Locker {
  readonly kind: LockKind
  readonly requests: readonly Request[]
}
export interface FileLocksPlan extends Checked {
  readonly programs: readonly Locker[]
  /** The first program ends somewhere, and the page ends its process. */
  readonly ends: boolean
}
export const VICTIM = 0
/** The first row belongs to the shell that has started the programs. */
export const slotOf = (program: number): number => program + 1
export const pageOf = ({ programs }: FileLocksPlan): number => programs.length
export const actorsOf = ({ programs, ends }: FileLocksPlan): number =>
  programs.length + Number(ends)

export enum N {
  /** The program makes the request with the number `a`. */
  ASKS = 1,
  /** It has got what it wanted. */
  GOT = 2,
  /** It was refused with the errno `b`. */
  REFUSED = 3,
  /** Its process is about to end, and has ended. All that it had is free again. */
  ENDS = 4,
  GONE = 5,
  /** The first program is gone. The page begins to end its process, and is through with that. */
  BURIES = 6,
  BURIED = 7,
  /** The kernel counts this program's locks on file `a` as those of the process or open file `b`, and the file is inode `d`. */
  OWNS = 8,
}
/** What the simulator saw. */
export enum Saw {
  /** The word `a` of the table of locks is `b` from now on. */
  ROW = FIRST_OF_PART,
}

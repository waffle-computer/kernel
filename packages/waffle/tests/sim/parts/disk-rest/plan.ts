/** Programs that change files while another tab has the volume, the disk Worker that rests meanwhile, and the page. */
import type { Checked } from "../../lock/changes.ts"
import { FIRST_OF_PART } from "../calls.ts"

export enum Act {
  /** A byte goes into the file that both programs know by its name, where this program is in it. Each is at its beginning at first. */
  WRITE = 1,
  /** That file gets another mode. */
  CHMOD = 2,
  /** A byte goes into a file of the program's own that has no name any more. It is gone with the program. */
  WRITE_NAMELESS = 3,
  /** The file that both programs know loses its name. */
  REMOVE = 4,
  /** It asks the disk Worker to save everything. When there is something to save it waits for that until the end, and does no more. */
  SYNC = 5,
}
/** What would be lost with this memory. Taking a name away changes the directory. */
export const isLasting = (act: number): boolean => act !== Act.WRITE_NAMELESS && act !== Act.SYNC

export interface Writer {
  readonly acts: readonly Act[]
  /** So long it does nothing at first. */
  readonly afterMs: number
}
export interface RestPlan extends Checked {
  readonly writers: readonly Writer[]
  /** These programs may end at any access. By their places in `writers`. */
  readonly ends: readonly number[]
  /** So long the word of the disk Worker is on its way to the page. */
  readonly hearsAfterMs: number
  /** Then the page wants its file back. The other tab keeps the lock, so the disk Worker waits in line and looks again by itself. */
  readonly wantsAfterMs?: number | undefined
  /** Then the page is left, and notes for the next page what isn't saved. */
  readonly leavesAfterMs?: number | undefined
}
export const MOST_WRITERS = 2
export const PAGE = 0
const FIRST_WRITER = 1
/** The numbers of their Workers begin with 0. */
export const actorOf = (writer: number): number => FIRST_WRITER + writer
export const writerOf = (actor: number): number => actor - FIRST_WRITER
export const diskOf = ({ writers }: RestPlan): number => FIRST_WRITER + writers.length
export const actorsOf = (plan: RestPlan): number => diskOf(plan) + 1

export enum N {
  /** A program begins with the act `a`, and its call has come back with the answer `b`. */
  CHANGES = 1,
  CHANGED,
  /** The page has put right what the program `a` has left. */
  BURIED,
  /** The disk Worker asks whether something would be lost, and hears `a`. */
  ASKS,
  ANSWERED,
  /** The page looks what the disk Worker's word means. `a` says whether there is a note after that. */
  HEARS,
  HEARD,
  /** The page is left, and has written a note if `a` is 1. */
  LEAVES,
  LEFT,
  /** The browser may end the tab now, and nothing goes on any more. `a` says whether there is a note. */
  OVER,
}
export enum Saw {
  /** Somebody has woken the disk Worker. */
  WAKES = FIRST_OF_PART,
  /** The file is `a` now, a `FileState`. */
  FILE = FIRST_OF_PART + 1,
  /** Somebody has read or changed when the file in the row `a` was last changed. */
  TIME_READ = FIRST_OF_PART + 2,
  TIME_CHANGED = FIRST_OF_PART + 3,
  /** Somebody has read that the file in the row `a` has `b` names. */
  LINKS_READ = FIRST_OF_PART + 4,
  /** The file in the row `a` has lost its last name. */
  NAME_LOST = FIRST_OF_PART + 5,
  /** The page has taken back what a lost program had half done. */
  UNDONE = FIRST_OF_PART + 6,
}

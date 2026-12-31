/** Workers that take turns with a few numbers, and what the page does to them. */
import type { Checked } from "../changes.ts"
import type { Tidies } from "../tidy.ts"

export const End = {
  /** The page marks it first and then ends it, as it does with a Worker that may be alive and well. */
  MARKED: "marked",
  /** The page ends it wherever it stands. */
  UNMARKED: "unmarked",
  /** It ends by itself after so many of its steps, and the page only learns that it is gone. */
  ALONE: "alone",
  /** It does all its work. */
  NEVER: "never",
} as const
export type End = (typeof End)[keyof typeof End]
/** A call of a Worker breaks down in the middle, as with a full stack. */
export interface Cut {
  /** In which of its changes, and before which access of it. */
  readonly change: number
  readonly steps: number
  /** The steps count from when the change is done, so the call breaks down while it frees the files that it has closed. */
  readonly whenDone?: boolean | undefined
  /** What tidies up after that is cut off too, after so many accesses. The next change does it then. */
  readonly again?: number | undefined
}
export interface Life {
  /** How often it changes something, and how long it sleeps after each change. */
  readonly times: number
  readonly restMs: number
  readonly end: End
  /** Milliseconds after it was started. */
  readonly afterMs: number
  /** Only for one that ends by itself. */
  readonly afterSteps: number
  /**
   * The browser stops its code with an error that it can catch, and what tidies up after a broken call may make so many accesses
   * more. WebKit was not seen to do that, but the lock has to hold all the same.
   */
  readonly goesOn?: number | undefined
  readonly cut?: Cut | undefined
  /**
   * Each of its changes closes two files that have no name any more. They are freed one after the other, each in a change. Before that it
   * has written to them and emptied them in steps.
   */
  readonly frees?: boolean | undefined
  /** Meanwhile it brings a program from a file, so many times. */
  readonly loads?: number | undefined
  /** Before each program it looks for one that is not there. Such a call frees nothing, so what is left to free waits for a later turn. */
  readonly seeks?: boolean | undefined
}
export interface DiskPlan {
  readonly times: number
  readonly restMs: number
  /** It ends by itself after so many of its steps. */
  readonly afterSteps?: number | undefined
}
export interface LivesPlan extends Checked, Tidies {
  /** For each number the Workers that have it, one after the other. */
  readonly lives: readonly (readonly Life[])[]
  readonly disk?: DiskPlan | undefined
  /** The page gives up the whole system after so many milliseconds. */
  readonly stopMs?: number | undefined
  /** After so many milliseconds a change of the page throws halfway. */
  readonly throwsMs?: number | undefined
}
export const PAGE = 0
/** The page, all lives in the order of their numbers, and the disk Worker. */
export const actorsOf = ({ lives, disk }: LivesPlan): number =>
  1 + lives.flat().length + Number(disk !== undefined)
/** Numbers of Workers begin with 1. */
export const actorOf = ({ lives }: LivesPlan, number: number, life: number): number =>
  1 + lives.slice(0, number - 1).flat().length + life
export const diskActor = ({ lives }: LivesPlan): number => 1 + lives.flat().length

/** What the page tells a Worker that it starts. */
export interface Letter {
  readonly number: number
  readonly birth: number
}
export enum N {
  /** It has the lock, and `a` and `b` are the two words that change together. */
  ENTER = 1,
  /** Its change is whole, and nobody else can have the lock yet. */
  DONE = 2,
  /** A Worker heard that it was told to stop, or it began too late. */
  STOPPED = 3,
  REFUSED = 4,
  /** The page is about to end actor `a`, which has the number `b`. */
  ENDS = 5,
  /** The number `b` of actor `a` is free again. The page has undone or finished `d` words of its last change. */
  FREED = 6,
  /** The page has said that the disk Worker is gone. */
  DISK_LOST = 7,
  /** The page is about to give up the system. */
  GIVES_UP = 8,
  /** It has told every Worker to stop, and given the lock back. */
  GIVEN_UP = 9,
  /** The page has asked the browser to end actor `a`. */
  TERMINATED = 10,
  /** Whatever a call that broke down has left is tidied up. */
  TIDIED = 11,
  /** The page has begun a change, and throws. */
  THROWS = 12,
  /** It has changed the word `a` of the tables that the lock guards. */
  STORED = 13,
  /** Whatever it did beside its changes is over, or was told to stop. */
  LOADED = 14,
  /** It has closed files, and frees them after this change. */
  FREES = 15,
  /** Before it tidies up it asks whether whoever has the number `a` in the lock was told to stop. */
  ASKS = 16,
  /** It has opened the handle `a`, or the page has undone that somebody closed it. */
  OPENS = 17,
  /**
   * A call hears that its Worker has to stop. Not one that only asks for that with `heed`: before it tidies up a Worker may still have
   * the lock, and leaves it to the page.
   */
  HEARS = 18,
  /** A notify on the lock, also when nobody was asleep yet. */
  NOTIFIES = 19,
  /** The page has waited for the lock to give up the system, and others had it. All Workers were asked to end, and it waits again. */
  WAITS_AGAIN = 20,
}

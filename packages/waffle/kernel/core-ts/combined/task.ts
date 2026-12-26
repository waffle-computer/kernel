/** What a Worker keeps about a process that lives in it. Everything others may need is in the shared tables. */
import type { SpawnRequest, StringBlock } from "../abi/calls.ts"
import type { Unfinished } from "./unfinished.ts"
import { MAIN_THREAD } from "./kernel/layout.ts"
import type { Callers } from "./fork-stack.ts"
import type { Image, Program, Starting } from "./program.ts"

export const NO_STRINGS: StringBlock = { bytes: new Uint8Array(0), count: 0 }

/** A child that `posix_spawn` has made, while its program is not running yet. */
export interface Preparing {
  readonly request: SpawnRequest
  /** The row of the child, or `NONE` until the call that makes it has answered. */
  slot: number
  pid: number
  /** How many of the file actions are done. */
  done: number
  /** What the call of the next one remembers while the parent waits. */
  readonly unfinished: Unfinished
}

export interface ThreadEntry {
  readonly number: number
  readonly argument: number
}

/** What a call remembers that waits for room in memory. All Workers have been asked to give up what they only keep. */
export interface Rounds {
  /** What all programs had then, and until when this call waits for them to have less. */
  readonly held: number
  readonly until: number
  /** How often it may still ask. */
  readonly left: number
}

/** Whether a process that waits next does so for room in memory. A call may wait several times for that. */
export enum ForRoom {
  NO,
  /** It is the first time in this call. */
  BEGINS,
  GOES_ON,
}

export class Task {
  argv = NO_STRINGS
  environ = NO_STRINGS
  /** The image that runs this process, or would if it were not lent to a child. */
  image: Image | undefined
  /** Set by a successful `exec`, until the old image has left. */
  next: Program | undefined
  /** Its exit status, once it has ended. The tables learn it when its memory is free again. */
  over: number | undefined
  /** It goes on in another Worker. */
  moved = false
  /** Its next fork is a `vfork`: the child borrows its memory. */
  borrowed = false
  /** The turn of its Worker in which it last lent its instance to a child. */
  lentIn = 0
  /** In how many calls of those that run there somebody has waited for room since then. */
  waitsBelow = 0
  /** A call of its was cut short by a signal that the C library had put off, and may be made again. */
  restarts = false
  /** The functions on its stack when it asked to fork, until that is answered. `undefined` when nobody has looked, see `Callers`. */
  callers: { readonly functions: Callers } | undefined
  /** Of its `fork`, while that waits for room. */
  rounds: Rounds | undefined
  needsRoom = ForRoom.NO
  /** What `fork` returns in this process. */
  forkResult = 0

  /** How to resume it. */
  resume: (() => void) | undefined
  /** It waits, and its Worker does not count it among those that could run. */
  isAway = false
  /** Its wake word when it began to wait. */
  seen = 0
  timer: ReturnType<typeof setTimeout> | undefined
  /** When its wait ends by itself, on the `performance.now()` clock. */
  deadline = Infinity
  /** When it has to ring the alarm of its process, on the same clock, see `alarmOf`. */
  alarm = Infinity
  /** The descriptors its program began with, for one that asks. */
  inherited: readonly number[] = []
  /** It gave way at a loop check, and goes on after a turn of the event loop. */
  yielding = false
  /** Its Worker had no time left for it, or it has used up its slice. So many checkpoints it passes the next time, whether there is time or not. */
  owed = 0
  /** While it waits: when it goes on in any case. */
  goesOnAt = Infinity
  /** Lets its parent go on, which waits until this one has waited, ended or used up two turns. */
  heldParent: (() => void) | undefined
  /** It waits for one of its children, so it starts nothing before that ends. */
  forChild = false
  /** Signal handlers that are running on stacks of their own. */
  handlers = 0
  /** The signal of the handler that runs, or 0 before it is taken, see `handling` in `kernel/core/handling.ts`. */
  handled = 0
  /** The process of the code around the kernel, which runs no program. */
  outside = false
  /** The child of the `posix_spawn` that it waits in. */
  preparing: Preparing | undefined
  /** What its `exec` or `posix_spawn` knows of the program while it waits for the rest. */
  starting: Starting | undefined
  /** The same of the calls whose handlers run, the outermost first. */
  readonly startsAside: (Starting | undefined)[] = []
  /** It has an event loop, so it also hears of the descriptors that it only looked at. */
  hears = false
  /** Lets others write where its `write` has begun and isn't through. */
  endWrite: (() => void) | undefined
  /** The `sync` it waits for, or 0. */
  ticket = 0
  /** Its `write` is over when the disk has what was written: the file was opened with `O_SYNC` or the like. */
  saves = false
  /** Its process has or had more than one thread. */
  threaded = false
  /** Others can look at its memory during a call, see `Guest.isShared`. So nothing is copied there that may turn out to be wrong. */
  isWatched = false
  /**
   * The descriptors that its call has looked up, and the open files that they were then. Those stay open until the call is
   * over. The tables know them too, as `P.Uses`. Empty when the process has one thread.
   */
  readonly uses: { readonly fd: number; readonly file: number }[] = []
  /** The program that it waited for last. */
  awaited: Program | undefined
  /** What a second or later thread began with. A child that it forks has it too. */
  entry: ThreadEntry | undefined
  /** How long it has run, in milliseconds, and since when it runs now. */
  ran = 0
  since = 0
  readonly limits = new Map<number, readonly [bigint, bigint]>()

  /** When it has to look again, for either. */
  get until(): number {
    return Math.min(this.deadline, this.alarm)
  }
  /**
   * `slot` is the row of this thread and `home` the one of its process. They are the same for a process's first thread,
   * which has the number `thread` = 1.
   */
  constructor(readonly slot: number, readonly pid: number, readonly home = slot, readonly thread = MAIN_THREAD) {}

  /** For a call that takes no more steps, whatever ended it. */
  writeEnds(): void {
    const { endWrite } = this
    if (!endWrite) return
    this.endWrite = undefined
    endWrite()
  }
}

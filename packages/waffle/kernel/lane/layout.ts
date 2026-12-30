/**
 * The lane: how a program that runs JavaScript in its Worker's own realm makes system calls. Such a program could change
 * whatever its Worker can reach, so its Worker never gets the kernel's memory. It gets two small buffers that no other
 * process has, and one Worker that has the tables answers for all of them.
 */

/** The words of a lane. */
export enum L {
  /** Whose turn it is, and what the program sleeps on. */
  Turn = 0,
  /** The program sleeps, so an answer has to wake it. */
  Asleep = 1,
  /** A signal is to be handled or the program has to end: its next loop check has to ask. */
  Attention = 2,
  /** Which import it calls, as its place in the module's list, or one of `Special`. */
  Import = 3,
  Reply = 4,
  Result = 5,
  /** Counts what happened to the process: a child that ended, a signal, or a descriptor that it has asked about. */
  News = 6,
  /** How many signal handlers run inside each other, the one that has just returned too. One that has jumped out isn't among them. */
  Depth = 7,
  /** `WORDS_PER_ARGUMENT` for each argument. */
  Args = 8,
  WORDS = 32,
}
export const WORDS_PER_ARGUMENT = 2
/** What `L.Asleep` and `L.Attention` say. */
export enum Flag {
  Down = 0,
  Up = 1,
}
/**
 * Who may write it: each side gives the turn away and never takes it, the program with what it asks, and the Worker that answers
 * with its answer.
 *
 * The page may give it to the program too, but only of a Worker that it ends itself. That one can sleep until then, and what it asked
 * last is lost. When a Worker has ended without the page, the turn stays as it is, because what the program asked last can be how it
 * ends. `LaneHost.lose` reads that, and its answer gives the turn back.
 *
 * Such a last word counts when nothing of the program can run any more after it. An exit that a signal handler comes before is none
 * yet: a program that loses its Worker then ends as if by SIGKILL, like one on Linux that is killed in a handler.
 */
export enum Turn {
  Program = 0,
  Kernel = 1,
}
export enum Reply {
  Done = 0,
  /** Run the program's signal handlers, say so with `Special.Handled`, and wait for the answer to the call itself. */
  Handle = 1,
  /** The process is over. */
  Gone = 2,
}
export enum Special {
  /** The handlers ran. The argument is what the dispatcher returned. */
  Handled = -1,
  /** The program ended without a call for it. The arguments are the signal that ends it or 0, and its exit code. */
  Ended = -2,
  /** The first word of a runner, which has the adapter and is about to run code of the program. */
  Begins = -3,
  /** Or this one: it can't run it, and the window says why. The argument is the length of that text in bytes. */
  Refuses = -4,
  /** The engine could not allocate the program's memory before it began. */
  NoMemory = -5,
}
/** What the dispatcher returns, as docs/host-abi.md has it. */
export enum Handled {
  RAN = 1,
  /** The handler was installed with `SA_RESTART`. */
  RESTARTS = 2,
  /** The call is not made again, whatever the handler was installed with. */
  NO_RESTART = 4,
  /** The program has no dispatcher. Only a Worker of this kind says it. */
  NOBODY = 8,
}
/** On Linux a call that has run such a handler doesn't wait any more. */
export const endsWaits = (flags: number): boolean =>
  (flags & Handled.RAN) !== 0 &&
  (flags & (Handled.RESTARTS | Handled.NO_RESTART)) !== (Handled.RESTARTS as number)
/**
 * What the answering Worker sleeps on. All lanes and all Workers with the tables ring it. Every program behind a lane can write
 * anything into it, so it only says that there may be something to do, and a ring can go unheard.
 */
export enum Bell {
  Rings = 0,
  WORDS = 16,
}
/** How a program ends after an error that nothing has caught. */
export const FAULT = 1
/** The first bytes of a window are not used, so that no pointer into it is null. */
export const WINDOW_START = 8
export const WINDOW_BYTES = 128 * 1024
/** Of the reason why a program can't run, in UTF-8. */
export const REASON_BYTES = 1024
/**
 * So many bytes of a message at a time, and of other data of which a call may give less than it was asked for. A whole
 * datagram is smaller, and an address and some descriptors fit into the window beside it.
 */
export const PIECE_BYTES = 64 * 1024

export interface LaneBuffers {
  /** `L.WORDS` words. */
  readonly control: SharedArrayBuffer
  /** What a call reads and writes in the program's memory is copied here. */
  readonly window: SharedArrayBuffer
  /** `Bell.WORDS` words. */
  readonly bell: SharedArrayBuffer
}
export function makeLane(bell: SharedArrayBuffer): LaneBuffers {
  return {
    control: new SharedArrayBuffer(L.WORDS * Int32Array.BYTES_PER_ELEMENT),
    window: new SharedArrayBuffer(WINDOW_BYTES),
    bell,
  }
}
export const makeBell = (): SharedArrayBuffer =>
  new SharedArrayBuffer(Bell.WORDS * Int32Array.BYTES_PER_ELEMENT)

/**
 * Say that there is something to do. Whoever only rings needs no answer. It always wakes, because a program could change a word
 * that says whether anybody sleeps.
 */
export function ring(bell: Int32Array): void {
  Atomics.add(bell, Bell.Rings, 1)
  Atomics.notify(bell, Bell.Rings)
}

/**
 * What the core's module, the module beside each program and the JavaScript around them say to each other. Nothing else is in
 * this file, so that the list of numbers for Rust can read it, see `tooling/kernel-numbers.ts`.
 */

/**
 * What a call of the module answers. 0 or more is its result, and a small negative number is an errno. These are neither.
 * The call has changed nothing then, so it can be made again as it was.
 */
export const Answer = {
  DONE: 0,
  /** It is over like that, and before the program goes on it has to run a signal handler, stop or leave. In a `Reply` that has an errno, the number beside it says so. */
  CALLED: 1,
  /** The caller has to wait until its wake word is no longer the one that comes with the answer. */
  NOT_YET: -0x1_0000,
  /** The same, and the disk Worker is what it waits for. */
  FROM_DISK: -0x1_0001,
  /** This Worker could not get the lock at once, or something of an earlier call has to be repaired first. */
  BUSY: -(2 ** 31) + 1,
  /** This call is not made in Rust, or not for this case. It goes when the last call is. */
  NOT_HERE: -(2 ** 31),
} as const

/** Who calls: the row of a thread, and above that the number of its Worker. */
export const Caller = { SLOT_BITS: 16, SLOT: 0xffff } as const

/** What a try or a step of a call says about itself. */
export const Step = {
  /** All bytes go in together, or none. */
  WHOLE: 1,
  /** The call has moved bytes already, so it does not wait for more. */
  LATER: 2,
  /** More steps may follow, so the open file has to stay the same. */
  MORE: 4,
  /** The call has waited and is made again. It goes on in the open file that it kept. */
  AGAIN: 8,
  /** Its time is over, so it does not wait any more. */
  LATE: 16,
} as const

/** What a thread waits for, and how it can end, while it exchanges its mappings. */

export const WaitFor = { Busy: 1, Buffer: 2 } as const

/** Everything is looked at again after a wait, so nobody has to say how it ended. */
export type Wait =
  | { readonly kind: typeof WaitFor.Busy; readonly part: number; readonly holder: number }
  | { readonly kind: typeof WaitFor.Buffer; readonly part: number }

/** It yields only without Busy and without the kernel's lock, so the program may be suspended there. */
export type Steps<T> = Generator<Wait, T, void>

export enum Ending {
  /** Copy and twin may be half done, because a thread of this memory was lost or broke off. */
  Torn,
  /** This thread's own exchange threw. Its memory is torn now, and its Busy is free. */
  Broken,
  /** Something threw while the thread went in or out, so its Worker doesn't know its turn. The kernel does, and buries it right. */
  Lost,
  /** An atomic instruction that can store, in a mapping for reading. */
  ReadOnly,
}

/** The host has to turn this into a trap. A program can catch a JavaScript error. */
export class ThreadEnded extends Error {
  constructor(
    readonly reason: Ending,
    options?: ErrorOptions,
  ) {
    super(`The thread cannot go on with its shared mappings (${Ending[reason]})`, options)
  }
}

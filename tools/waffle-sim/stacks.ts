/** Stands in for `import.meta.url`, which has paths of this machine. */
export const PROGRAM_URL = "https://program.invalid/main.js"

function refusedLimit(): never {
  throw new Error("The errors of a simulated program have no frames, so it cannot set their number")
}

/**
 * A stack says where a program is loaded, which is another address in each process, and who has called it, with paths of this machine.
 * The engine writes it when somebody reads it for the first time, or in a garbage collection that finds one of its functions gone. So it
 * would also depend on when that comes. But the engine keeps no stack for any error while the limit of its length is not a number, and
 * then it has nothing to write. Somebody who looks for a fault of the simulator itself can take this out of `IN_RUN` to see where it is,
 * but then the hash of a run says nothing.
 *
 * Two places in the kernel want more of a stack than a text for people. `fork-stack.ts` sets the limit, and reads in which functions a
 * program is that forks with only some of its copies. No suite does that, and one that did would end with the error above.
 * `intrinsics/core.ts` knows JavaScriptCore by the `sourceURL` of an error, so here it sleeps as in other browsers.
 */
const NO_FRAMES: PropertyDescriptor = { configurable: true, get: () => 0, set: refusedLimit }

/** What a program has written over the stack of an error. */
const written = new WeakMap<Error, unknown>()
/** As in Firefox, `stack` is on the prototype. In all browsers it is a text. */
const STACK_WITHOUT_FRAMES: PropertyDescriptor = {
  configurable: true,
  get(this: Error) {
    return written.has(this) ? written.get(this) : String(this)
  },
  set(this: Error, value: unknown) {
    written.set(this, value)
  },
}

/** The engine's own does not look at the limit. */
function captureStackTrace(target: Error): void {
  target.stack = String(target)
}

const IN_RUN: readonly (readonly [object, string, PropertyDescriptor])[] = [
  [Error, "stackTraceLimit", NO_FRAMES],
  [Error, "captureStackTrace", { configurable: true, value: captureStackTrace, writable: true }],
  [Error.prototype, "stack", STACK_WITHOUT_FRAMES],
]

function restore(owner: object, name: string, before: PropertyDescriptor | undefined): void {
  if (before) Object.defineProperty(owner, name, before)
  else Reflect.deleteProperty(owner, name)
}

/** Answers what gives back the members from before. When one of them can't be replaced, those before it are given back at once. */
function takeFrames(): () => void {
  const replaced: Parameters<typeof restore>[] = []
  const giveBack = (): void => {
    for (const entry of replaced) restore(...entry)
  }
  try {
    for (const [owner, name, descriptor] of IN_RUN) {
      const before = Object.getOwnPropertyDescriptor(owner, name)
      Object.defineProperty(owner, name, descriptor)
      replaced.push([owner, name, before])
    }
  } catch (error) {
    giveBack()
    throw error
  }
  return giveBack
}

/**
 * While `run` goes on, no error that is made has frames in its stack: not those of the programs, of the engine or of the simulator. One
 * from before keeps what it has.
 */
export async function withoutFrames<T>(run: () => Promise<T>): Promise<T> {
  const giveBack = takeFrames()
  try {
    return await run()
  } finally {
    giveBack()
  }
}
/** The same for what is done at once, such as the setup and the checks of several threads. */
export function withoutFramesNow<T>(run: () => T): T {
  const giveBack = takeFrames()
  try {
    return run()
  } finally {
    giveBack()
  }
}

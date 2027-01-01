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
 */
const NO_FRAMES: PropertyDescriptor = { configurable: true, get: () => 0, set: refusedLimit }

function giveStack(target: object, value: unknown): void {
  Object.defineProperty(target, "stack", { configurable: true, value, writable: true })
}
/** As in Firefox, `stack` is on the prototype. In all browsers it is a text. */
const STACK_WITHOUT_FRAMES: PropertyDescriptor = {
  configurable: true,
  get(this: Error) {
    return String(this)
  },
  set(this: Error, value: unknown) {
    giveStack(this, value)
  },
}

/** The engine's own does not look at the limit. */
const captureStackTrace = (target: object): void => giveStack(target, String(target))

const IN_RUN: readonly (readonly [object, string, PropertyDescriptor])[] = [
  [Error, "stackTraceLimit", NO_FRAMES],
  [Error, "captureStackTrace", { configurable: true, value: captureStackTrace, writable: true }],
  [Error.prototype, "stack", STACK_WITHOUT_FRAMES],
]

function restore(owner: object, name: string, before: PropertyDescriptor | undefined): void {
  if (before) Object.defineProperty(owner, name, before)
  else Reflect.deleteProperty(owner, name)
}

/**
 * While `run` goes on, no error that is made has frames in its stack: not those of the programs, of the engine or of the simulator. One
 * from before keeps what it has.
 */
export async function withoutFrames<T>(run: () => Promise<T>): Promise<T> {
  const before = IN_RUN.map(
    ([owner, name]) => [owner, name, Object.getOwnPropertyDescriptor(owner, name)] as const,
  )
  for (const [owner, name, descriptor] of IN_RUN) Object.defineProperty(owner, name, descriptor)
  try {
    return await run()
  } finally {
    for (const entry of before) restore(...entry)
  }
}

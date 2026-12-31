import { resolve, sep } from "node:path"

/**
 * Stands in for the address of a program, which is another one in each process, and for `import.meta.url`, which has paths of this
 * machine.
 */
export const PROGRAM_URL = "https://program.invalid/main.js"
/** A program is loaded from memory. */
const FROM_MEMORY = "blob:"
const CHECKOUT = resolve(import.meta.dir, "..", "..") + sep
/** Of every program that was loaded. A module still names its address after the bytes there are gone. */
const addresses = new Set<string>()
export const rememberProgram = (address: string): void => void addresses.add(address)
/** Whether the engine has written into it where something is, in this process or on this machine. */
export function namesPlaces(text: string): boolean {
  if (text.includes(CHECKOUT)) return true
  if (!text.includes(FROM_MEMORY)) return false
  for (const address of addresses) if (text.includes(address)) return true
  return false
}
/** As in a new process. */
const FRAMES_MOST = 10

/** What the program itself was doing. Below that is the simulator, with paths of this machine, and whoever has called it. */
function stackOfProgram(error: Error, frames: readonly NodeJS.CallSite[]): string {
  const own = frames.filter((frame) => frame.getFileName()?.startsWith(FROM_MEMORY))
  return [String(error)].concat(own.map(placeOf)).join("\n    at ")
}
function placeOf(frame: NodeJS.CallSite): string {
  const name = frame.getFunctionName()
  const shown = name === null || name === "" ? "<anonymous>" : name
  return `${shown} (${PROGRAM_URL}:${frame.getLineNumber()}:${frame.getColumnNumber()})`
}

/**
 * A program can read the stack of an error, and send it to somebody. So while `run` goes on, a stack is the same in each process and on
 * every machine. The engine asks when somebody reads it for the first time, or when a collection finds a function of the stack gone. Then
 * it doesn't ask, and writes the whole stack itself: see `ErrorName`. An error that nobody has asked before the end of the run has its
 * whole stack, too. All programs of a run share the limit of its length, as they share `Error`, and the next run starts without theirs.
 */
export async function withStacksOfPrograms<T>(run: () => Promise<T>): Promise<T> {
  const { prepareStackTrace, stackTraceLimit } = Error
  Object.assign(Error, { prepareStackTrace: stackOfProgram, stackTraceLimit: FRAMES_MOST })
  try {
    return await run()
  } finally {
    Object.assign(Error, { prepareStackTrace, stackTraceLimit })
  }
}

/**
 * A collection between the making of an error and the first look at its stack would decide what a program reads there. So these read it as
 * they make an error. The engine makes some errors itself, and nobody can be there first: see `UnrepeatableTextError`.
 */
const ErrorName = {
  ERROR: "Error",
  AGGREGATE: "AggregateError",
  RANGE: "RangeError",
  SYNTAX: "SyntaxError",
  TYPE: "TypeError",
} as const
type ErrorName = (typeof ErrorName)[keyof typeof ErrorName]
type ErrorConstructors = Readonly<Record<ErrorName, Function>>

function readingItsStack(constructor: Function): Function {
  const make = (given: unknown[], as: Function): object => {
    const error = Reflect.construct(constructor, given, as) as Error
    void error.stack
    return error
  }
  return new Proxy(constructor, {
    apply: (_, __, given) => make(given, constructor),
    construct: (_, given, as) => make(given, as),
  })
}
const constructorsWith = (change: (constructor: Function) => Function): ErrorConstructors =>
  Object.fromEntries(
    Object.values(ErrorName).map((name) => [name, change(Reflect.get(globalThis, name))]),
  ) as unknown as ErrorConstructors
/** For a thread, where the engine writes every stack and no trace keeps one. */
export const engineErrors = constructorsWith((constructor) => constructor)
export const errorsWithStacks = constructorsWith(readingItsStack)

/** What a trace would say is another text in each process, so no other run could repeat it. */
export class UnrepeatableTextError extends Error {
  override readonly name = "UnrepeatableTextError"

  constructor(text: string) {
    super(
      `A trace would name a place of this process or this machine. A collection came before the first look at the stack of an error that the engine or the simulator has made: ${text}`,
    )
  }
}

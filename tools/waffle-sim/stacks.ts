/**
 * Stands in for the address of a program, which is another one in each process, and for `import.meta.url`, which has paths of this
 * machine.
 */
export const PROGRAM_URL = "https://program.invalid/main.js"
/** A program is loaded from memory. */
const FROM_MEMORY = "blob:"

/** What the program itself was doing. Below that is the simulator, with paths of this machine, and whoever has called it. */
function stackOfProgram(error: Error, frames: readonly NodeJS.CallSite[]): string {
  const own = frames.filter((frame) => frame.getFileName()?.startsWith(FROM_MEMORY))
  return [String(error)].concat(own.map(placeOf)).join("\n    at ")
}
function placeOf(frame: NodeJS.CallSite): string {
  const name = frame.getFunctionName() ?? "<anonymous>"
  return `${name} (${PROGRAM_URL}:${frame.getLineNumber()}:${frame.getColumnNumber()})`
}

/**
 * A program can read the stack of an error, and send it to somebody. So while `run` goes on, a stack is the same in each process and on
 * every machine. The engine asks only when somebody reads it: afterwards an error has its whole stack again.
 */
export async function withStacksOfPrograms<T>(run: () => Promise<T>): Promise<T> {
  const before = Error.prepareStackTrace
  Error.prepareStackTrace = stackOfProgram
  try {
    return await run()
  } finally {
    Error.prepareStackTrace = before
  }
}

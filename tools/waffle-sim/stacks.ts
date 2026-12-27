/**
 * Stands in for the address of a program, which is another one in each process, and for `import.meta.url`, which has paths of this
 * machine.
 */
export const PROGRAM_URL = "https://program.invalid/main.js"
/** A program is loaded from memory. */
const FROM_MEMORY = "blob:"

/** What the program itself was doing. Below that is the simulator, with paths of this machine, and whoever has called it. */
function stackOfProgram(error: Error, frames: readonly NodeJS.CallSite[]): string {
  const lines = frames.flatMap((frame) => {
    const file = frame.getFileName()
    return file?.startsWith(FROM_MEMORY) ? [String(frame).replace(file, PROGRAM_URL)] : []
  })
  return [String(error)].concat(lines).join("\n    at ")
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

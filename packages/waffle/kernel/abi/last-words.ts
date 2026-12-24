/** What a program died of that breaks down. It can't say so itself, so the kernel does, on the program's own stderr. */
export const STDERR = 2
/** Whoever reads there and takes nothing for so long gets no more. */
export const PATIENCE_MS = 5000

/** Its stack ran out. On Linux that is a signal, and nobody writes a message about it. */
export const isOverflow = (error: unknown): boolean =>
  error instanceof RangeError || (error as Error | undefined)?.name === "InternalError"
/** Engines have a text for a trap, but none for an exception of the program that nobody caught. */
export function lastWordsOf(error: unknown): string {
  if (isOverflow(error)) return ""
  if (error instanceof WebAssembly.Exception) return "Uncaught WebAssembly.Exception\n"
  return `${String(error)}\n`
}

/** What a report says of an error. Its stack is left out: it has paths of this machine. */
export function errorCause(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error)
}

/** What an error is about, without the specifics that may follow. */
export const firstLineOf = (message: string): string => message.split("\n", 1)[0]!
/**
 * Lines that look like a stack at the end of a text. In a run no error has any, but a program may write some itself, and not the same
 * ones each time.
 */
export const withoutStack = (text: string): string => text.replace(/\n[ \t]+at [^]*$/, "")

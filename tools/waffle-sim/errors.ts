/** What a report says of an error. Its stack is left out: it has paths of this machine. */
export function errorCause(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error)
}

/** What an error is about, without the specifics that may follow. */
export const firstLineOf = (message: string): string => message.split("\n", 1)[0]!
/**
 * In the thread of an actor, a stack in a text names the program by an address that is new in each process. What comes before it is the
 * same in each. In a `World` the whole stack is.
 */
export const withoutStack = (text: string): string => text.replace(/\n[ \t]+at [^]*$/, "")

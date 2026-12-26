/** What a report says of an error. Its stack is left out: it has paths of this machine. */
export function errorCause(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error)
}

/** The part of a message that each process repeats. A stack may follow, which names the program by a new address each time. */
export const firstLineOf = (message: string): string => message.split("\n", 1)[0]!

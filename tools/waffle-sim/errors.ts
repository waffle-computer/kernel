/** What a report says of an error. Its stack is left out: it has paths of this machine. */
export function errorCause(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error)
}

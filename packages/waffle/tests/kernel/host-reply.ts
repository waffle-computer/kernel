/** A host action must finish on the selected core. An errno is truthy too. */
export function completed(reply: boolean | void, what: string): void {
  if (reply !== true) throw new Error(`the host did not ${what}`)
}

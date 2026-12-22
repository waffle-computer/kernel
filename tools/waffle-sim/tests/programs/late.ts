let evaluations = 0
evaluations += 1

/** How often this module ran. It should be once, however often it is asked for. */
export function answer(): string {
  return `late ${evaluations}`
}

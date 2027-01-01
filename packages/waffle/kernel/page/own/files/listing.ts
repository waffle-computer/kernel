import type { Steps } from "./steps.ts"

export interface Listed {
  readonly name: string
  readonly ino: number
  readonly type: number
}
/** The names in an open directory, in the order in which they were made. `name` is only for an error, and the rest as in `Steps.list`. */
export async function namesIn(steps: Steps, handle: number, name: string): Promise<Listed[]> {
  const all: Listed[] = []
  await steps.list(handle, name, (each, ino, type) => {
    if (each !== "." && each !== "..") all.push({ name: each, ino, type })
    return true
  })
  return all
}

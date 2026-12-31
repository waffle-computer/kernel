import type { Steps } from "./steps.ts"

export interface Listed {
  readonly name: string
  readonly ino: number
  readonly type: number
}
/** The names in an open directory, in the order in which they were made, and all of one step. `name` is only for an error. */
export async function namesIn(steps: Steps, handle: number, name: string): Promise<Listed[]> {
  let all: Listed[] = []
  const add = (each: string, ino: number, type: number): boolean => {
    if (each !== "." && each !== "..") all.push({ name: each, ino, type })
    return true
  }
  await steps.step(name, () => {
    all = []
    return steps.files.readdir(handle, 0, add)
  })
  return all
}

import type { Steps } from "./steps.ts"

export interface Listed {
  readonly name: string
  readonly ino: number
  readonly type: number
}
/**
 * Names in creation order. Each part is a separate step, so stop at the count from the first part.
 * A program appending names between parts cannot extend the reading indefinitely.
 */
export async function namesIn(steps: Steps, handle: number, name: string): Promise<Listed[]> {
  const all: Listed[] = []
  let limit = 0
  await steps.list(handle, name, (each, ino, type) => {
    if (each === ".") limit = steps.files.inRust.namesAtStart(handle)
    else if (each !== "..") all.push({ name: each, ino, type })
    return all.length < limit
  })
  return all
}

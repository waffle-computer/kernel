import type { Layout } from "./layout.ts"

/** What names are mixed with. `makeLookup` does the same while it reads a path. An enum, because Bun puts its numbers into the code. */
export enum Mix {
  WORD = 0x9e3779b1,
  BUCKET = 0x85ebca77,
}

/** The hash of a name of `length` bytes, packed into words. */
export function hashOf(name: Int32Array, length: number): number {
  let hash = 0
  for (let i = 0; i < (length + 3) >> 2; i++) {
    const mixed = Math.imul(hash ^ name[i]!, Mix.WORD)
    hash = mixed ^ (mixed >>> 15)
  }
  return hash ^ length
}

/** The word where the list of names begins that a name with this hash in row `parent` is in. */
export function bucketOf(at: Layout, hash: number, parent: number): number {
  const mixed = Math.imul(hash ^ Math.imul(parent, Mix.WORD), Mix.BUCKET)
  return at.buckets + ((mixed ^ (mixed >>> 15)) & at.bucketMask)
}

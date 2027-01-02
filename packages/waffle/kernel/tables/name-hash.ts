import type { Layout } from "./store.ts"

/** What names are mixed with. `path.rs` does the same while it reads a path. An enum, because Bun puts its numbers into the code. */
export enum Mix {
  WORD = 0x9e3779b1,
  BUCKET = 0x85ebca77,
}

/** The hash of a name of `length` bytes, packed into words from `first` on. */
export function hashOf(words: Int32Array, length: number, first = 0): number {
  let hash = 0
  for (let i = 0; i < (length + 3) >> 2; i++) {
    const mixed = Math.imul(hash ^ words[first + i]!, Mix.WORD)
    hash = mixed ^ (mixed >>> 15)
  }
  return hash ^ length
}

/** The same number, but with the high bits of it in the low ones too, which are all that a mask leaves. */
export function spread(hash: number): number {
  const mixed = Math.imul(hash, Mix.BUCKET)
  return mixed ^ (mixed >>> 15)
}
/** The word where the list of names begins that a name with this hash in row `parent` is in. */
export const bucketOf = (at: Layout, hash: number, parent: number): number =>
  at.buckets + (spread(hash ^ Math.imul(parent, Mix.WORD)) & at.bucketMask)

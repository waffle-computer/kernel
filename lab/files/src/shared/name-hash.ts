import type { Layout } from "./layout.ts"

/** The hash of a name of `length` bytes, packed into words. `SharedStore.pack` makes the same one while it reads a path. */
export function hashOf(name: Int32Array, length: number): number {
  let hash = 0
  for (let i = 0; i < (length + 3) >> 2; i++) {
    const mixed = Math.imul(hash ^ name[i]!, 0x9e3779b1)
    hash = mixed ^ (mixed >>> 15)
  }
  return hash ^ length
}

/** The word where the list of names begins that a name with this hash in row `parent` is in. */
export function bucketOf(at: Layout, hash: number, parent: number): number {
  const mixed = Math.imul(hash ^ Math.imul(parent, 0x9e3779b1), 0x85ebca77)
  return at.buckets + ((mixed ^ (mixed >>> 15)) & at.bucketMask)
}
